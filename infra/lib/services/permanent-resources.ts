import { Annotations, ArnFormat, Stack } from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import { Construct } from 'constructs';
import { ProjectConfig } from '../config';
import { AURORA_CLUSTER_ID, TABLE } from '../data-names';
import { DATA_OUTPUT, FOUNDATION_OUTPUT, IDENTITY_OUTPUT, NETWORK_OUTPUT, permanentOutput } from '../permanent-outputs';

export const DATABASE_PORT = 5432;

/** The permanent resources as seen from the per-session stack. */
export class PermanentResources extends Construct {
  readonly vpc: ec2.IVpc;
  readonly databaseSecurityGroup: ec2.ISecurityGroup;
  readonly databaseHost = permanentOutput('Data', DATA_OUTPUT.auroraEndpoint);
  readonly databaseClusterArn: string;
  readonly masterSecret: secretsmanager.ISecret;
  readonly gameTable: dynamodb.ITable;
  readonly activityTable: dynamodb.ITable;
  readonly sessionsTable: dynamodb.ITable;
  readonly mediaBucket: s3.IBucket;
  readonly resultsBucket: s3.IBucket;
  readonly userPoolId = permanentOutput('Identity', IDENTITY_OUTPUT.userPoolId);
  readonly webClientId = permanentOutput('Identity', IDENTITY_OUTPUT.webClientId);
  private readonly stack = Stack.of(this);

  constructor(scope: Construct, id: string, config: ProjectConfig) {
    super(scope, id);
    const zones = [...config.availabilityZones];

    this.vpc = ec2.Vpc.fromVpcAttributes(this, 'Vpc', {
      vpcId: permanentOutput('Network', NETWORK_OUTPUT.vpcId),
      availabilityZones: zones,
      publicSubnetIds: zones.map((_, index) => permanentOutput('Network', NETWORK_OUTPUT.publicSubnetId(index))),
      isolatedSubnetIds: zones.map((_, index) => permanentOutput('Network', NETWORK_OUTPUT.privateSubnetId(index))),
    });
    // Nothing here adds routes, so the route tables are not needed.
    Annotations.of(this.vpc).acknowledgeWarning('@aws-cdk/aws-ec2:noSubnetRouteTableId');
    this.databaseSecurityGroup = ec2.SecurityGroup.fromSecurityGroupId(
      this,
      'Database',
      permanentOutput('Data', DATA_OUTPUT.auroraSecurityGroupId),
      { allowAllOutbound: false },
    );
    this.databaseClusterArn = this.stack.formatArn({
      service: 'rds',
      resource: 'cluster',
      resourceName: AURORA_CLUSTER_ID,
      arnFormat: ArnFormat.COLON_RESOURCE_NAME,
    });
    this.masterSecret = secretsmanager.Secret.fromSecretCompleteArn(
      this,
      'MasterSecret',
      permanentOutput('Data', DATA_OUTPUT.auroraMasterSecretArn),
    );
    this.gameTable = dynamodb.Table.fromTableName(this, 'GameTable', TABLE.game);
    this.activityTable = dynamodb.Table.fromTableName(this, 'ActivityTable', TABLE.activity);
    this.sessionsTable = dynamodb.Table.fromTableName(this, 'SessionsTable', TABLE.sessions);
    this.mediaBucket = s3.Bucket.fromBucketAttributes(this, 'Media', {
      bucketName: permanentOutput('Data', DATA_OUTPUT.mediaBucketName),
      region: config.region,
    });
    this.resultsBucket = s3.Bucket.fromBucketName(
      this,
      'Results',
      permanentOutput('Foundation', FOUNDATION_OUTPUT.resultsBucketName),
    );
  }

  /** ARN for signing in to the database as `user` with IAM. */
  databaseUserArn(user: string) {
    const resourceId = permanentOutput('Data', DATA_OUTPUT.auroraResourceId);
    return `arn:aws:rds-db:${this.stack.region}:${this.stack.account}:dbuser:${resourceId}/${user}`;
  }
}
