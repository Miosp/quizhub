import { Match } from 'aws-cdk-lib/assertions';
import { expectTagged, templateOf } from './fixtures';

const template = templateOf('Data');

describe('Aurora', () => {
  const cluster = () => {
    const [resource] = Object.values(template.findResources('Custom::AuroraExpressCluster'));
    return resource;
  };

  test('is created by a custom resource, because the free plan needs express configuration', () => {
    template.resourceCountIs('AWS::RDS::DBCluster', 0);
    template.resourceCountIs('Custom::AuroraExpressCluster', 1);
  });

  test('is kept when the stack or the resource goes away', () => {
    expect(cluster()).toMatchObject({ DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Retain' });
  });

  test('has a fixed identifier, because CI roles refer to it', () => {
    expect(cluster().Properties.ClusterIdentifier).toBe('quizhub');
  });

  test('pauses at 0 ACU, scales to 4 ACU and keeps one day of point-in-time backups', () => {
    expect(cluster().Properties).toMatchObject({
      MinCapacity: '0',
      MaxCapacity: '4',
      SecondsUntilAutoPause: '300',
      BackupRetentionDays: '1',
      ReaderPromotionTier: '0',
    });
  });

  test('may use every zone of the data subnets for its reader', () => {
    expect(cluster().Properties.Zones).toBe('eu-central-1a,eu-central-1b,eu-central-1c');
  });

  test('is tagged for daily backups and as permanent', () => {
    expect(cluster().Properties.Tags).toEqual(
      expect.arrayContaining([
        { Key: 'backup', Value: 'daily' },
        { Key: 'lifetime', Value: 'permanent' },
        { Key: 'project', Value: 'quizhub' },
      ]),
    );
  });

  test('has no master secret: the master user signs in with IAM', () => {
    template.resourceCountIs('AWS::SecretsManager::Secret', 0);
    template.resourceCountIs('AWS::RDS::DBProxy', 0);
  });

  test('may only create and change its own cluster and instances', () => {
    const statements = Object.values(template.findResources('AWS::IAM::Policy')).flatMap(
      (policy) => policy.Properties.PolicyDocument.Statement,
    );
    const rdsStatements = statements.filter((statement: { Action: string | string[] }) =>
      [statement.Action].flat().some((action) => action.startsWith('rds:')),
    );
    expect(rdsStatements.length).toBeGreaterThan(0);
    for (const statement of rdsStatements) {
      const actions = [statement.Action].flat();
      const resources = JSON.stringify(statement.Resource);
      if (actions.every((action: string) => action.startsWith('rds:Describe'))) continue;
      expect(resources).toMatch(/cluster:quizhub|db:quizhub-\*|subgrp:|pg:default\.aurora-postgresql\*|og:default:aurora-postgresql-\*/);
      expect(resources).not.toMatch(/db:\*/);
    }
  });

  /** Whether the role that drives the cluster may do `action` on a resource that matches `resource`. */
  const isCompleteMay = (action: string, resource: RegExp) =>
    Object.values(template.findResources('AWS::IAM::Policy'))
      .filter((policy) => JSON.stringify(policy.Properties.Roles).includes('AuroraIsCompleteRole'))
      .flatMap((policy) => policy.Properties.PolicyDocument.Statement)
      .some(
        (statement: { Effect: string; Action: string | string[]; Resource: unknown }) =>
          statement.Effect === 'Allow' &&
          [statement.Action].flat().includes(action) &&
          [statement.Resource].flat().some((arn) => resource.test(JSON.stringify(arn))),
      );

  test('may put its cluster and the writer that express configuration creates in the VPC', () => {
    expect(isCompleteMay('rds:EnableVpcNetworking', /cluster:quizhub"/)).toBe(true);
    expect(isCompleteMay('rds:EnableInternetAccessGateway', /cluster:quizhub"/)).toBe(true);
    expect(isCompleteMay('rds:CreateDBCluster', /cluster:quizhub"/)).toBe(true);
    expect(isCompleteMay('rds:CreateDBCluster', /db:quizhub-\*/)).toBe(true);
  });

  test('may remove the tags that its settings no longer have', () => {
    expect(isCompleteMay('rds:RemoveTagsFromResource', /cluster:quizhub"/)).toBe(true);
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

test.each(['AWS::DynamoDB::Table', 'AWS::S3::Bucket', 'AWS::EC2::SecurityGroup'])('every %s is tagged lifetime=permanent', (type) => {
  expectTagged(template, type, { lifetime: 'permanent' });
});

test('template snapshot', () => {
  expect(template.toJSON()).toMatchSnapshot();
});
