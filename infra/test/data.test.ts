import { Match } from 'aws-cdk-lib/assertions';
import { expectTagged, templateOf } from './fixtures';

const template = templateOf('Data');

describe('Aurora', () => {
  test('is protected, encrypted and backed up', () => {
    template.hasResource('AWS::RDS::DBCluster', {
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: {
        Engine: 'aurora-postgresql',
        StorageEncrypted: true,
        DeletionProtection: true,
        BackupRetentionPeriod: 7,
        DatabaseInsightsMode: 'standard',
      },
    });
  });

  test('uses IAM authentication and no proxy or secret rotation', () => {
    template.hasResourceProperties('AWS::RDS::DBCluster', { EnableIAMDatabaseAuthentication: true });
    template.resourceCountIs('AWS::RDS::DBProxy', 0);
    template.resourceCountIs('AWS::SecretsManager::RotationSchedule', 0);
  });

  test('pauses at 0 ACU and scales to 4 ACU', () => {
    template.hasResourceProperties('AWS::RDS::DBCluster', {
      ServerlessV2ScalingConfiguration: { MinCapacity: 0, MaxCapacity: 4 },
    });
  });

  test('has a writer and a failover reader in different zones', () => {
    const instances = Object.values(template.findResources('AWS::RDS::DBInstance'));
    expect(instances.map(({ Properties }) => Properties.AvailabilityZone).sort()).toEqual([
      'eu-central-1a',
      'eu-central-1b',
    ]);
    for (const { Properties, DeletionPolicy } of instances) {
      expect(Properties).toMatchObject({ DBInstanceClass: 'db.serverless', PromotionTier: 0 });
      expect(DeletionPolicy).toBe('Retain');
    }
  });

  test('runs in the three data subnets', () => {
    const [group] = Object.values(template.findResources('AWS::RDS::DBSubnetGroup'));
    const subnets = group.Properties.SubnetIds.map((subnet: object) => JSON.stringify(subnet));
    expect(subnets).toHaveLength(3);
    for (const subnet of subnets) expect(subnet).toContain('VpcdataSubnet');
  });

  test('security group opens nothing by itself', () => {
    template.hasResourceProperties('AWS::EC2::SecurityGroup', { SecurityGroupIngress: Match.absent() });
    template.resourceCountIs('AWS::EC2::SecurityGroupIngress', 0);
  });

  test('is tagged for daily and continuous backups; its instances are not', () => {
    expectTagged(template, 'AWS::RDS::DBCluster', { backup: 'daily', 'backup-continuous': 'enabled' });
    for (const { Properties } of Object.values(template.findResources('AWS::RDS::DBInstance'))) {
      expect(Properties.Tags.map(({ Key }: { Key: string }) => Key)).not.toContain('backup');
    }
  });
});

test('the cluster identifier is fixed, because CI roles refer to it', () => {
  template.hasResourceProperties('AWS::RDS::DBCluster', { DBClusterIdentifier: 'quizhub' });
});

describe('DynamoDB', () => {
  test('there are exactly three tables', () => {
    template.resourceCountIs('AWS::DynamoDB::Table', 3);
  });

  test.each(['game', 'activity'])('%s is protected, on-demand and expires items', (tableName) => {
    template.hasResource('AWS::DynamoDB::Table', {
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: {
        TableName: tableName,
        KeySchema: [
          { AttributeName: 'pk', KeyType: 'HASH' },
          { AttributeName: 'sk', KeyType: 'RANGE' },
        ],
        AttributeDefinitions: [
          { AttributeName: 'pk', AttributeType: 'S' },
          { AttributeName: 'sk', AttributeType: 'S' },
        ],
        BillingMode: 'PAY_PER_REQUEST',
        DeletionProtectionEnabled: true,
        TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: true },
      },
    });
  });

  test('game has PITR and daily backups', () => {
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      TableName: 'game',
      PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
      Tags: Match.arrayWith([{ Key: 'backup', Value: 'daily' }]),
    });
  });

  test('sessions has only a partition key', () => {
    template.hasResource('AWS::DynamoDB::Table', {
      DeletionPolicy: 'Retain',
      Properties: {
        TableName: 'sessions',
        KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
        AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
        PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: false },
        TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: true },
      },
    });
  });

  test.each(['activity', 'sessions'])('%s has no backups', (tableName) => {
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      TableName: tableName,
      Tags: Match.not(Match.arrayWith([Match.objectLike({ Key: 'backup' })])),
    });
  });
});

describe('media bucket', () => {
  test('is private, encrypted, versioned and retained', () => {
    template.hasResource('AWS::S3::Bucket', {
      DeletionPolicy: 'Retain',
      Properties: {
        PublicAccessBlockConfiguration: {
          BlockPublicAcls: true,
          BlockPublicPolicy: true,
          IgnorePublicAcls: true,
          RestrictPublicBuckets: true,
        },
        BucketEncryption: {
          ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } }],
        },
        VersioningConfiguration: { Status: 'Enabled' },
      },
    });
  });

  test('requires TLS', () => {
    template.hasResourceProperties('AWS::S3::BucketPolicy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({ Effect: 'Deny', Condition: { Bool: { 'aws:SecureTransport': 'false' } } }),
        ]),
      },
    });
  });

  test('only uploads expire, after one day, including old versions', () => {
    template.hasResourceProperties('AWS::S3::Bucket', {
      LifecycleConfiguration: {
        Rules: [
          {
            Prefix: 'uploads/',
            Status: 'Enabled',
            ExpirationInDays: 1,
            NoncurrentVersionExpiration: { NoncurrentDays: 1 },
          },
        ],
      },
    });
  });

  test('accepts presigned uploads only from the web app', () => {
    template.hasResourceProperties('AWS::S3::Bucket', {
      CorsConfiguration: {
        CorsRules: [
          {
            AllowedOrigins: ['https://play.quizhub.ludwina.top'],
            AllowedMethods: ['PUT'],
            AllowedHeaders: ['content-type'],
            MaxAge: 3000,
          },
        ],
      },
    });
  });

  test('lets only distributions of this account read, and only public media', () => {
    const [policy] = Object.values(template.findResources('AWS::S3::BucketPolicy'));
    const allowed = policy.Properties.PolicyDocument.Statement.filter(
      ({ Effect }: { Effect: string }) => Effect === 'Allow',
    );
    expect(allowed).toEqual([
      {
        Effect: 'Allow',
        Principal: { Service: 'cloudfront.amazonaws.com' },
        Action: 's3:GetObject',
        Resource: { 'Fn::Join': ['', [{ 'Fn::GetAtt': [expect.stringMatching(/^Media/), 'Arn'] }, '/public/*']] },
        Condition: { ArnLike: { 'aws:SourceArn': 'arn:aws:cloudfront::066690795187:distribution/*' } },
      },
    ]);
  });

  test('sends object events to EventBridge', () => {
    template.hasResourceProperties('AWS::S3::Bucket', {
      NotificationConfiguration: { EventBridgeConfiguration: { EventBridgeEnabled: true } },
    });
  });
});

test.each([
  'AWS::RDS::DBCluster',
  'AWS::RDS::DBInstance',
  'AWS::DynamoDB::Table',
  'AWS::S3::Bucket',
  'AWS::SecretsManager::Secret',
  'AWS::EC2::SecurityGroup',
])('every %s is tagged lifetime=permanent', (type) => {
  expectTagged(template, type, { lifetime: 'permanent' });
});

test('template snapshot', () => {
  expect(template.toJSON()).toMatchSnapshot();
});
