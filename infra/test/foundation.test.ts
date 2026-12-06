import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { context as featureFlags } from '../cdk.json';
import { CONFIG } from '../lib/config';
import { FoundationStack } from '../lib/foundation-stack';

const ACCOUNT = '066690795187';
const SUBJECT_PREFIX = 'repo:Miosp@30725330/quizhub@1473746680';

const EXPECTED_TRUSTED_SUBJECTS: Record<string, string[]> = {
  'quizhub-gh-images': [`${SUBJECT_PREFIX}:environment:aws-build`],
  'quizhub-gh-deploy': [`${SUBJECT_PREFIX}:environment:aws-dev`, `${SUBJECT_PREFIX}:environment:aws-demo`],
  'quizhub-gh-permanent': [`${SUBJECT_PREFIX}:environment:aws-permanent`],
  'quizhub-gh-diff': [`${SUBJECT_PREFIX}:environment:aws-permanent-diff`],
  'quizhub-gh-destroy': [`${SUBJECT_PREFIX}:environment:aws-nightly`],
};

const CDK_BOOTSTRAP_ROLE_ARNS = ['eu-central-1', 'us-east-1'].flatMap((region) =>
  ['deploy', 'file-publishing', 'image-publishing', 'lookup'].map(
    (kind) => `arn:aws:iam::${ACCOUNT}:role/cdk-hnb659fds-${kind}-role-${ACCOUNT}-${region}`,
  ),
);

/** Actions that only exist account-wide. */
const ALLOWED_UNSCOPED_ACTIONS = ['ecr:GetAuthorizationToken', 'cloudformation:ListStacks', 'cloudformation:DescribeStacks'];

interface Statement {
  Action: string | string[];
  Resource: unknown;
}

const app = new App({ context: featureFlags });
const stack = new FoundationStack(app, 'Foundation', {
  env: { account: CONFIG.account, region: CONFIG.region },
  config: CONFIG,
});
const template = Template.fromStack(stack);

const roleLogicalId = (roleName: string) => {
  const [id] = Object.entries(template.findResources('AWS::IAM::Role')).find(
    ([, role]) => role.Properties.RoleName === roleName,
  )!;
  return id;
};

const statementsOf = (policyResources: Record<string, any>) =>
  Object.values(policyResources).flatMap((policy) => policy.Properties.PolicyDocument.Statement as Statement[]);

const allIdentityStatements = () => [
  ...statementsOf(template.findResources('AWS::IAM::Policy')),
  ...statementsOf(template.findResources('AWS::IAM::ManagedPolicy')),
  ...Object.values(template.findResources('AWS::IAM::Role')).flatMap((role) =>
    (role.Properties.Policies ?? []).flatMap((policy: any) => policy.PolicyDocument.Statement as Statement[]),
  ),
];

const statementsOfRole = (roleName: string) => {
  const id = roleLogicalId(roleName);
  return statementsOf(
    template.findResources('AWS::IAM::Policy', { Properties: { Roles: [{ Ref: id }] } }),
  );
};

const actionsOf = (statement: Statement) => [statement.Action].flat();

describe('GitHub OIDC', () => {
  test('provider trusts only the STS audience', () => {
    template.hasResourceProperties('AWS::IAM::OIDCProvider', {
      Url: 'https://token.actions.githubusercontent.com',
      ClientIdList: ['sts.amazonaws.com'],
    });
  });

  test('exactly the expected CI roles exist', () => {
    const roleNames = Object.values(template.findResources('AWS::IAM::Role')).map((role) => role.Properties.RoleName);
    expect(roleNames.sort()).toEqual(Object.keys(EXPECTED_TRUSTED_SUBJECTS).sort());
  });

  test.each(Object.entries(EXPECTED_TRUSTED_SUBJECTS))('%s trusts exactly %j', (roleName, subjects) => {
    template.hasResourceProperties('AWS::IAM::Role', {
      RoleName: roleName,
      AssumeRolePolicyDocument: {
        Statement: [
          {
            Action: 'sts:AssumeRoleWithWebIdentity',
            Effect: 'Allow',
            Principal: { Federated: Match.anyValue() },
            Condition: {
              StringEquals: {
                'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
                'token.actions.githubusercontent.com:sub': subjects,
              },
            },
          },
        ],
      },
    });
  });
});

describe('IAM', () => {
  test('no role has managed or inline policies attached', () => {
    for (const role of Object.values(template.findResources('AWS::IAM::Role'))) {
      expect(role.Properties.ManagedPolicyArns).toBeUndefined();
      expect(role.Properties.Policies).toBeUndefined();
    }
    template.resourceCountIs('AWS::IAM::ManagedPolicy', 0);
  });

  test('no wildcard actions', () => {
    const actions = allIdentityStatements().flatMap(actionsOf);
    expect(actions.length).toBeGreaterThan(0);
    expect(actions.filter((action) => action.includes('*'))).toEqual([]);
  });

  test('only account-wide actions use Resource "*"', () => {
    const unscoped = allIdentityStatements().filter((statement) => [statement.Resource].flat().includes('*'));
    expect(unscoped.length).toBeGreaterThan(0);
    for (const statement of unscoped) {
      for (const action of actionsOf(statement)) {
        expect(ALLOWED_UNSCOPED_ACTIONS).toContain(action);
      }
    }
  });

  test.each(['quizhub-gh-deploy', 'quizhub-gh-permanent', 'quizhub-gh-destroy'])(
    '%s may assume exactly the CDK bootstrap roles in both regions',
    (roleName) => {
      const assume = statementsOfRole(roleName).filter((statement) =>
        actionsOf(statement).some((action) => action.startsWith('sts:')),
      );
      expect(assume).toHaveLength(1);
      expect(actionsOf(assume[0])).toEqual(['sts:AssumeRole']);
      expect([assume[0].Resource].flat().sort()).toEqual([...CDK_BOOTSTRAP_ROLE_ARNS].sort());
    },
  );

  test('gh-diff may only assume the CDK lookup roles, which read', () => {
    const statements = statementsOfRole('quizhub-gh-diff');
    expect(statements.flatMap(actionsOf)).toEqual(['sts:AssumeRole']);
    expect([statements[0].Resource].flat().sort()).toEqual(
      CDK_BOOTSTRAP_ROLE_ARNS.filter((arn) => arn.includes('-lookup-role-')).sort(),
    );
  });

  test('gh-images cannot assume other roles', () => {
    const actions = statementsOfRole('quizhub-gh-images').flatMap(actionsOf);
    expect(actions.length).toBeGreaterThan(0);
    expect(actions.filter((action) => action.startsWith('sts:'))).toEqual([]);
  });

  test('gh-images can check whether an image tag already exists', () => {
    const actions = statementsOfRole('quizhub-gh-images').flatMap(actionsOf);
    expect(actions).toEqual(expect.arrayContaining(['ecr:DescribeImages', 'ecr:PutImage']));
  });
});

describe('permissions besides the CDK bootstrap roles', () => {
  const AURORA = `arn:aws:rds:eu-central-1:${ACCOUNT}:cluster:quizhub`;

  const grantsOf = (roleName: string) =>
    Object.fromEntries(
      statementsOfRole(roleName)
        .filter((statement) => !actionsOf(statement).includes('sts:AssumeRole'))
        .map((statement) => [actionsOf(statement).sort().join(), [statement.Resource].flat().sort()]),
    );

  test('gh-deploy can run the one-off tasks and guard deployments', () => {
    expect(grantsOf('quizhub-gh-deploy')).toEqual({
      's3:PutObject': [expect.anything()],
      'cloudformation:DescribeStacks': [
        `arn:aws:cloudformation:eu-central-1:${ACCOUNT}:stack/Network/*`,
        `arn:aws:cloudformation:eu-central-1:${ACCOUNT}:stack/Services-*/*`,
      ],
      'states:ListExecutions': [`arn:aws:states:eu-central-1:${ACCOUNT}:stateMachine:GameLoop-*`],
      'ecs:RunTask': [
        `arn:aws:ecs:eu-central-1:${ACCOUNT}:task-definition/quizhub-*-loadgen:*`,
        `arn:aws:ecs:eu-central-1:${ACCOUNT}:task-definition/quizhub-*-migrate:*`,
      ],
      'ecs:DescribeTasks,ecs:StopTask': [`arn:aws:ecs:eu-central-1:${ACCOUNT}:task/Services-*/*`],
      'iam:PassRole': [
        `arn:aws:iam::${ACCOUNT}:role/Services-*-Loadgen*`,
        `arn:aws:iam::${ACCOUNT}:role/Services-*-Migrate*`,
      ],
      'rds:DescribeDBClusters,rds:ModifyDBCluster': [AURORA],
    });
  });

  test('gh-deploy can pass roles only to ECS tasks', () => {
    const [pass] = statementsOfRole('quizhub-gh-deploy').filter((statement) =>
      actionsOf(statement).includes('iam:PassRole'),
    );
    expect(pass).toMatchObject({ Condition: { StringEquals: { 'iam:PassedToService': 'ecs-tasks.amazonaws.com' } } });
  });

  test('gh-permanent can raise the database capacity again for a running environment', () => {
    expect(grantsOf('quizhub-gh-permanent')).toEqual({
      'rds:DescribeDBClusters,rds:ModifyDBCluster': [AURORA],
      'cloudformation:DescribeStacks': [`arn:aws:cloudformation:eu-central-1:${ACCOUNT}:stack/Services-*/*`],
    });
  });

  test('gh-destroy can reset the database capacity and delete configuration versions', () => {
    expect(grantsOf('quizhub-gh-destroy')).toEqual({
      'rds:DescribeDBClusters,rds:ModifyDBCluster': [AURORA],
      'appconfig:DeleteHostedConfigurationVersion,appconfig:ListConfigurationProfiles,appconfig:ListHostedConfigurationVersions':
        [`arn:aws:appconfig:eu-central-1:${ACCOUNT}:application/*`],
      'states:ListExecutions': [
        `arn:aws:states:eu-central-1:${ACCOUNT}:stateMachine:GameLoop-*`,
        `arn:aws:states:eu-central-1:${ACCOUNT}:stateMachine:PublishTemplate-*`,
      ],
      'states:StopExecution': [
        `arn:aws:states:eu-central-1:${ACCOUNT}:execution:GameLoop-*:*`,
        `arn:aws:states:eu-central-1:${ACCOUNT}:execution:PublishTemplate-*:*`,
      ],
      'cloudformation:DescribeStacks,cloudformation:ListStacks': ['*'],
    });
  });
});

describe('ECR', () => {
  test('one immutable, scanned, retained repository per image', () => {
    template.resourceCountIs('AWS::ECR::Repository', CONFIG.imageRepositories.length);
    for (const name of CONFIG.imageRepositories) {
      template.hasResource('AWS::ECR::Repository', {
        DeletionPolicy: 'Retain',
        Properties: {
          RepositoryName: `quizhub/${name}`,
          ImageTagMutability: 'IMMUTABLE',
          ImageScanningConfiguration: { ScanOnPush: true },
        },
      });
    }
  });

  test('untagged images expire before they count against the kept images', () => {
    const repository = Object.values(template.findResources('AWS::ECR::Repository'))[0];
    const rules = JSON.parse(repository.Properties.LifecyclePolicy.LifecyclePolicyText).rules;
    expect(rules).toEqual([
      expect.objectContaining({ rulePriority: 1, selection: expect.objectContaining({ tagStatus: 'untagged' }) }),
      expect.objectContaining({ rulePriority: 2, selection: expect.objectContaining({ tagStatus: 'any' }) }),
    ]);
  });
});

describe('results bucket', () => {
  test('is private and retained', () => {
    template.hasResource('AWS::S3::Bucket', {
      DeletionPolicy: 'Retain',
      Properties: {
        PublicAccessBlockConfiguration: {
          BlockPublicAcls: true,
          BlockPublicPolicy: true,
          IgnorePublicAcls: true,
          RestrictPublicBuckets: true,
        },
      },
    });
  });

  test('rejects plain HTTP', () => {
    template.hasResourceProperties('AWS::S3::BucketPolicy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: 'Deny',
            Condition: { Bool: { 'aws:SecureTransport': 'false' } },
          }),
        ]),
      },
    });
  });
});

describe('DNS', () => {
  test('hosted zone for the delegated subdomain is retained', () => {
    template.hasResource('AWS::Route53::HostedZone', {
      DeletionPolicy: 'Retain',
      Properties: { Name: 'quizhub.ludwina.top.' },
    });
  });

  test('apex has a placeholder A record for the Cognito custom domain', () => {
    template.hasResourceProperties('AWS::Route53::RecordSet', {
      Name: 'quizhub.ludwina.top.',
      Type: 'A',
    });
  });
});

test.each([
  ['AWS::ECR::Repository', 'Tags'],
  ['AWS::S3::Bucket', 'Tags'],
  ['AWS::IAM::Role', 'Tags'],
  ['AWS::IAM::OIDCProvider', 'Tags'],
  ['AWS::Route53::HostedZone', 'HostedZoneTags'],
])('every %s is tagged lifetime=permanent', (type, tagProperty) => {
  const resources = Object.values(template.findResources(type));
  expect(resources.length).toBeGreaterThan(0);
  for (const resource of resources) {
    expect(resource.Properties[tagProperty]).toEqual(
      expect.arrayContaining([{ Key: 'lifetime', Value: 'permanent' }]),
    );
  }
});

test('template snapshot', () => {
  expect(template.toJSON()).toMatchSnapshot();
});
