import { CfnOutput, Duration, RemovalPolicy, Stack, StackProps, Tags } from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';
import { AURORA_POINT_IN_TIME_RETENTION_DAYS, BACKUP_DAILY_TAG } from './backup-settings';
import { AuroraCluster } from './aurora-cluster';
import { PROJECT_TAG, ProjectConfig } from './config';
import { AURORA_CLUSTER_ID, MEDIA_PREFIX, TABLE } from './data-names';
import { SUBNET_GROUP } from './network-stack';
import { DATA_OUTPUT } from './permanent-outputs';

const AURORA_MIN_ACU = 0;
const AURORA_MAX_ACU = 4;
const AURORA_SECONDS_UNTIL_AUTO_PAUSE = 300;
const READER_FAILOVER_TIER = 0;
const LIFETIME_TAG = { key: 'lifetime', value: 'permanent' } as const;
const UPLOADS_EXPIRY_DAYS = 1;
const UPLOAD_CORS_MAX_AGE_SECONDS = 3000;

export interface DataStackProps extends StackProps {
  readonly config: ProjectConfig;
  readonly vpc: ec2.IVpc;
  /** Built Lambda binaries, for the custom resource that creates the Aurora cluster. */
  readonly artifactsDir: string;
}

/** Permanent: Aurora cluster, DynamoDB tables, media bucket. */
export class DataStack extends Stack {
  readonly cluster: AuroraCluster;
  readonly auroraSubnetGroup: rds.SubnetGroup;
  readonly gameTable: dynamodb.Table;
  readonly activityTable: dynamodb.Table;
  readonly sessionsTable: dynamodb.Table;
  readonly mediaBucket: s3.Bucket;

  constructor(scope: Construct, id: string, props: DataStackProps) {
    super(scope, id, props);
    Tags.of(this).add(LIFETIME_TAG.key, LIFETIME_TAG.value);
    const { vpc } = props;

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

    this.cluster = new AuroraCluster(this, 'Aurora', {
      clusterIdentifier: AURORA_CLUSTER_ID,
      subnetGroup: this.auroraSubnetGroup,
      securityGroup,
      zones: props.config.availabilityZones,
      minCapacity: AURORA_MIN_ACU,
      maxCapacity: AURORA_MAX_ACU,
      secondsUntilAutoPause: AURORA_SECONDS_UNTIL_AUTO_PAUSE,
      backupRetentionDays: AURORA_POINT_IN_TIME_RETENTION_DAYS,
      readerPromotionTier: READER_FAILOVER_TIER,
      // Stack tags do not reach a cluster created by a custom resource.
      tags: {
        [BACKUP_DAILY_TAG.key]: BACKUP_DAILY_TAG.value,
        [LIFETIME_TAG.key]: LIFETIME_TAG.value,
        project: PROJECT_TAG,
      },
      artifactsDir: props.artifactsDir,
    });

    this.gameTable = this.table('GameTable', TABLE.game, { pointInTimeRecovery: true });
    Tags.of(this.gameTable).add(BACKUP_DAILY_TAG.key, BACKUP_DAILY_TAG.value);
    this.activityTable = this.table('ActivityTable', TABLE.activity);
    this.sessionsTable = this.table('SessionsTable', TABLE.sessions, { sortKey: false });

    this.mediaBucket = new s3.Bucket(this, 'Media', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: true,
      cors: [
        {
          allowedOrigins: [`https://play.${props.config.zoneName}`],
          allowedMethods: [s3.HttpMethods.PUT],
          allowedHeaders: ['content-type'],
          maxAge: UPLOAD_CORS_MAX_AGE_SECONDS,
        },
      ],
      lifecycleRules: [
        {
          prefix: MEDIA_PREFIX.uploads,
          expiration: Duration.days(UPLOADS_EXPIRY_DAYS),
          noncurrentVersionExpiration: Duration.days(UPLOADS_EXPIRY_DAYS),
        },
      ],
      removalPolicy: RemovalPolicy.RETAIN,
    });
    // L1, because the L2 property deploys a custom resource Lambda.
    const cfnMediaBucket = this.mediaBucket.node.defaultChild as s3.CfnBucket;
    cfnMediaBucket.notificationConfiguration = { eventBridgeConfiguration: { eventBridgeEnabled: true } };

    // Any distribution of this account, because distributions are recreated with every session.
    this.mediaBucket.addToResourcePolicy(
      new iam.PolicyStatement({
        principals: [new iam.ServicePrincipal('cloudfront.amazonaws.com')],
        actions: ['s3:GetObject'],
        resources: [this.mediaBucket.arnForObjects(`${MEDIA_PREFIX.public}*`)],
        conditions: { ArnLike: { 'aws:SourceArn': `arn:aws:cloudfront::${this.account}:distribution/*` } },
      }),
    );

    new CfnOutput(this, DATA_OUTPUT.mediaBucketName, { value: this.mediaBucket.bucketName });
    new CfnOutput(this, DATA_OUTPUT.auroraSecurityGroupId, { value: securityGroup.securityGroupId });
    new CfnOutput(this, DATA_OUTPUT.auroraEndpoint, { value: this.cluster.endpoint });
    new CfnOutput(this, DATA_OUTPUT.auroraResourceId, { value: this.cluster.resourceId });
  }

  private table(id: string, tableName: string, { sortKey = true, pointInTimeRecovery = false } = {}) {
    return new dynamodb.Table(this, id, {
      tableName,
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      sortKey: sortKey ? { name: 'sk', type: dynamodb.AttributeType.STRING } : undefined,
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'ttl',
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: pointInTimeRecovery },
      deletionProtection: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });
  }
}
