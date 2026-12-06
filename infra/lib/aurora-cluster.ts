import { ArnFormat, CustomResource, Duration, RemovalPolicy, Stack } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as cr from 'aws-cdk-lib/custom-resources';
import { Construct } from 'constructs';
import { RustFunction } from './rust-function';

const QUERY_INTERVAL = Duration.seconds(30);
const TOTAL_TIMEOUT = Duration.hours(1);
const IS_COMPLETE_TIMEOUT = Duration.minutes(1);
const ENGINE = 'aurora-postgresql';

export interface AuroraClusterProps {
  readonly clusterIdentifier: string;
  readonly subnetGroup: rds.ISubnetGroup;
  readonly securityGroup: ec2.ISecurityGroup;
  /** Zones of the subnet group; the reader goes to the first one without the writer. */
  readonly zones: readonly string[];
  readonly minCapacity: number;
  readonly maxCapacity: number;
  readonly secondsUntilAutoPause: number;
  readonly backupRetentionDays: number;
  readonly readerPromotionTier: number;
  readonly tags: Record<string, string>;
  readonly artifactsDir: string;
}

/**
 * Aurora PostgreSQL with express configuration, the only kind the free account plan creates, in the
 * data subnets with a writer and a reader. CloudFormation cannot place express clusters in a VPC yet,
 * so a custom resource creates the cluster. Deleting the resource keeps the cluster.
 */
export class AuroraCluster extends Construct {
  readonly endpoint: string;
  readonly resourceId: string;

  constructor(scope: Construct, id: string, props: AuroraClusterProps) {
    super(scope, id);
    const stack = Stack.of(this);
    const rdsArn = (resource: string, resourceName: string) =>
      stack.formatArn({ service: 'rds', resource, resourceName, arnFormat: ArnFormat.COLON_RESOURCE_NAME });
    const clusterArn = rdsArn('cluster', props.clusterIdentifier);
    const instancesArn = rdsArn('db', `${props.clusterIdentifier}-*`);

    const onEvent = new RustFunction(this, 'OnEvent', {
      name: 'aurora-cluster-event',
      artifactsDir: props.artifactsDir,
    });
    const isComplete = new RustFunction(this, 'IsComplete', {
      name: 'aurora-cluster-complete',
      artifactsDir: props.artifactsDir,
      timeout: IS_COMPLETE_TIMEOUT,
    });
    // RDS authorizes the internet access gateway setting even when the cluster is created without it.
    isComplete.addToRolePolicy(
      new iam.PolicyStatement({
        actions: [
          'rds:EnableVpcNetworking',
          'rds:EnableInternetAccessGateway',
          'rds:ModifyDBCluster',
          'rds:AddTagsToResource',
          'rds:RemoveTagsFromResource',
          'rds:DescribeDBClusters',
        ],
        resources: [clusterArn],
      }),
    );
    // RDS also authorizes the default parameter and option groups that the new cluster and instances use.
    const defaultGroups = {
      clusterParameters: rdsArn('cluster-pg', `default.${ENGINE}*`),
      instanceParameters: rdsArn('pg', `default.${ENGINE}*`),
      options: rdsArn('og', `default:${ENGINE}-*`),
    };
    isComplete.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['rds:CreateDBCluster'],
        resources: [defaultGroups.clusterParameters, defaultGroups.options],
      }),
    );
    isComplete.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['rds:CreateDBCluster', 'rds:CreateDBInstance'],
        resources: [rdsArn('subgrp', props.subnetGroup.subnetGroupName)],
      }),
    );
    isComplete.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['rds:CreateDBInstance'],
        resources: [defaultGroups.instanceParameters, defaultGroups.options],
      }),
    );
    // Express configuration creates the writer together with the cluster.
    isComplete.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['rds:CreateDBCluster', 'rds:CreateDBInstance', 'rds:DescribeDBInstances'],
        resources: [clusterArn, instancesArn],
      }),
    );
    // Listing instances with a filter is authorized against all instances.
    isComplete.addToRolePolicy(
      new iam.PolicyStatement({ actions: ['rds:DescribeDBInstances'], resources: [rdsArn('db', '*')] }),
    );

    const provider = new cr.Provider(this, 'Provider', {
      onEventHandler: onEvent,
      isCompleteHandler: isComplete,
      queryInterval: QUERY_INTERVAL,
      totalTimeout: TOTAL_TIMEOUT,
    });
    const cluster = new CustomResource(this, 'Resource', {
      serviceToken: provider.serviceToken,
      resourceType: 'Custom::AuroraExpressCluster',
      removalPolicy: RemovalPolicy.RETAIN,
      properties: {
        ClusterIdentifier: props.clusterIdentifier,
        SubnetGroupName: props.subnetGroup.subnetGroupName,
        SecurityGroupId: props.securityGroup.securityGroupId,
        Zones: props.zones.join(','),
        MinCapacity: String(props.minCapacity),
        MaxCapacity: String(props.maxCapacity),
        SecondsUntilAutoPause: String(props.secondsUntilAutoPause),
        BackupRetentionDays: String(props.backupRetentionDays),
        ReaderPromotionTier: String(props.readerPromotionTier),
        Tags: Object.entries(props.tags).map(([Key, Value]) => ({ Key, Value })),
      },
    });
    this.endpoint = cluster.getAttString('Endpoint');
    this.resourceId = cluster.getAttString('ResourceId');
  }
}
