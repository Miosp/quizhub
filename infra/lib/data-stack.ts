import { CfnOutput, Duration, RemovalPolicy, Stack, StackProps, Tags } from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';
import { AURORA_POINT_IN_TIME_RETENTION_DAYS, BACKUP_CONTINUOUS_TAG, BACKUP_DAILY_TAG } from './backup-settings';
import { ProjectConfig } from './config';
import { SUBNET_GROUP } from './network-stack';

const AURORA_VERSION = rds.AuroraPostgresEngineVersion.VER_18_4;
const AURORA_MIN_ACU = 0;
const AURORA_MAX_ACU = 4;
const AURORA_DEFAULT_DATABASE = 'library';
const AURORA_MASTER_USERNAME = 'postgres';
const READER_FAILOVER_TIER = 0;
const UPLOADS_PREFIX = 'uploads/';
const UPLOADS_EXPIRY_DAYS = 1;
const AURORA_CLUSTER_TYPE = 'AWS::RDS::DBCluster';

export interface DataStackProps extends StackProps {
  readonly config: ProjectConfig;
  readonly vpc: ec2.IVpc;
}

/** Permanent: Aurora cluster, DynamoDB tables, media bucket. */
export class DataStack extends Stack {
  readonly cluster: rds.DatabaseCluster;
  readonly auroraSubnetGroup: rds.SubnetGroup;
  readonly gameTable: dynamodb.Table;
  readonly activityTable: dynamodb.Table;
  readonly mediaBucket: s3.Bucket;

  constructor(scope: Construct, id: string, props: DataStackProps) {
    super(scope, id, props);
    Tags.of(this).add('lifetime', 'permanent');
    const { vpc } = props;
    const [writerZone, readerZone] = props.config.availabilityZones;

    const securityGroup = new ec2.SecurityGroup(this, 'AuroraSecurityGroup', {
      vpc,
      description: 'Aurora cluster',
      allowAllOutbound: false,
    });
    securityGroup.applyRemovalPolicy(RemovalPolicy.RETAIN);

    this.auroraSubnetGroup = new rds.SubnetGroup(this, 'AuroraSubnetGroup', {
      vpc,
      description: 'Isolated data subnets',
      vpcSubnets: { subnetGroupName: SUBNET_GROUP.data },
      removalPolicy: RemovalPolicy.RETAIN,
    });

    const masterSecret = new rds.DatabaseSecret(this, 'AuroraMasterSecret', { username: AURORA_MASTER_USERNAME });
    masterSecret.applyRemovalPolicy(RemovalPolicy.RETAIN);

    const reader = rds.ClusterInstance.serverlessV2('Reader', {
      scaleWithWriter: true,
      availabilityZone: readerZone,
    });
    this.cluster = new rds.DatabaseCluster(this, 'Aurora', {
      engine: rds.DatabaseClusterEngine.auroraPostgres({ version: AURORA_VERSION }),
      credentials: rds.Credentials.fromSecret(masterSecret),
      defaultDatabaseName: AURORA_DEFAULT_DATABASE,
      serverlessV2MinCapacity: AURORA_MIN_ACU,
      serverlessV2MaxCapacity: AURORA_MAX_ACU,
      writer: rds.ClusterInstance.serverlessV2('Writer', { availabilityZone: writerZone }),
      readers: [reader],
      vpc,
      subnetGroup: this.auroraSubnetGroup,
      securityGroups: [securityGroup],
      iamAuthentication: true,
      storageEncrypted: true,
      backup: { retention: Duration.days(AURORA_POINT_IN_TIME_RETENTION_DAYS) },
      databaseInsightsMode: rds.DatabaseInsightsMode.STANDARD,
      deletionProtection: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });
    // The L2 reader only offers tiers 1 and 2.
    const cfnReader = this.cluster.node.findChild('Reader').node.defaultChild as rds.CfnDBInstance;
    cfnReader.promotionTier = READER_FAILOVER_TIER;

    for (const tag of [BACKUP_DAILY_TAG, BACKUP_CONTINUOUS_TAG]) {
      Tags.of(this.cluster).add(tag.key, tag.value, { includeResourceTypes: [AURORA_CLUSTER_TYPE] });
    }

    this.gameTable = this.table('GameTable', 'game', true);
    Tags.of(this.gameTable).add(BACKUP_DAILY_TAG.key, BACKUP_DAILY_TAG.value);
    this.activityTable = this.table('ActivityTable', 'activity', false);

    this.mediaBucket = new s3.Bucket(this, 'Media', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: true,
      lifecycleRules: [
        {
          prefix: UPLOADS_PREFIX,
          expiration: Duration.days(UPLOADS_EXPIRY_DAYS),
          noncurrentVersionExpiration: Duration.days(UPLOADS_EXPIRY_DAYS),
        },
      ],
      removalPolicy: RemovalPolicy.RETAIN,
    });
    // L1, because the L2 property deploys a custom resource Lambda.
    const cfnMediaBucket = this.mediaBucket.node.defaultChild as s3.CfnBucket;
    cfnMediaBucket.notificationConfiguration = { eventBridgeConfiguration: { eventBridgeEnabled: true } };

    new CfnOutput(this, 'MediaBucketName', { value: this.mediaBucket.bucketName });
  }

  private table(id: string, tableName: string, pointInTimeRecoveryEnabled: boolean) {
    return new dynamodb.Table(this, id, {
      tableName,
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'ttl',
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled },
      deletionProtection: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });
  }
}
