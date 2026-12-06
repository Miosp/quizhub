import { CfnOutput, Duration, Fn, RemovalPolicy, Stack, StackProps, Tags } from 'aws-cdk-lib';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';
import { ProjectConfig } from './config';
import { AURORA_CLUSTER_ID } from './data-names';
import { FOUNDATION_OUTPUT } from './permanent-outputs';
import { GAME_LOOP_ID, ONE_OFF_TASK_IDS, PUBLISH_TEMPLATE_ID, SERVICES_STACK_PREFIX, taskFamily } from './services/names';

const GITHUB_OIDC_URL = 'https://token.actions.githubusercontent.com';
const GITHUB_OIDC_HOST = 'token.actions.githubusercontent.com';
const STS_AUDIENCE = 'sts.amazonaws.com';
const CDK_BOOTSTRAP_QUALIFIER = 'hnb659fds';
const CDK_BOOTSTRAP_ROLE_KINDS = ['deploy', 'file-publishing', 'image-publishing', 'lookup'];
const IMAGES_KEPT_PER_REPOSITORY = 20;
const UNTAGGED_IMAGE_EXPIRY_DAYS = 7;

/**
 * Cognito custom domains require the parent domain to resolve to an A record.
 * 192.0.2.1 is reserved for documentation (RFC 5737) and never routes anywhere.
 */
const APEX_PLACEHOLDER_IP = '192.0.2.1';

/**
 * GitHub environments that may assume each CI role. The `environment:` subject carries no
 * branch, so each environment must restrict deployments to `main` in the GitHub settings.
 */
export const GITHUB_ROLE_ENVIRONMENTS = {
  'gh-images': ['aws-build'],
  'gh-deploy': ['aws-dev', 'aws-demo'],
  'gh-permanent': ['aws-permanent'],
  'gh-diff': ['aws-permanent-diff'],
  'gh-destroy': ['aws-nightly'],
} as const;

type GithubRoleName = keyof typeof GITHUB_ROLE_ENVIRONMENTS;

export interface FoundationStackProps extends StackProps {
  readonly config: ProjectConfig;
}

/** Permanent, deployed by hand: CI identity, image registries, results bucket, DNS zone. */
export class FoundationStack extends Stack {
  readonly roles: Record<GithubRoleName, iam.Role>;
  readonly repositories: ecr.Repository[];
  readonly resultsBucket: s3.Bucket;
  readonly zone: route53.PublicHostedZone;

  constructor(scope: Construct, id: string, props: FoundationStackProps) {
    super(scope, id, props);
    Tags.of(this).add('lifetime', 'permanent');
    const { config } = props;

    const provider = new iam.OidcProviderNative(this, 'GithubOidc', {
      url: GITHUB_OIDC_URL,
      clientIds: [STS_AUDIENCE],
    });

    this.repositories = config.imageRepositories.map(
      (name) =>
        new ecr.Repository(this, `Repo-${name}`, {
          repositoryName: `quizhub/${name}`,
          imageTagMutability: ecr.TagMutability.IMMUTABLE,
          imageScanOnPush: true,
          lifecycleRules: [
            {
              rulePriority: 1,
              tagStatus: ecr.TagStatus.UNTAGGED,
              maxImageAge: Duration.days(UNTAGGED_IMAGE_EXPIRY_DAYS),
            },
            { rulePriority: 2, tagStatus: ecr.TagStatus.ANY, maxImageCount: IMAGES_KEPT_PER_REPOSITORY },
          ],
          removalPolicy: RemovalPolicy.RETAIN,
        }),
    );

    this.resultsBucket = new s3.Bucket(this, 'Results', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });

    this.zone = new route53.PublicHostedZone(this, 'Zone', { zoneName: config.zoneName });
    this.zone.applyRemovalPolicy(RemovalPolicy.RETAIN);
    new route53.ARecord(this, 'ApexPlaceholder', {
      zone: this.zone,
      target: route53.RecordTarget.fromIpAddresses(APEX_PLACEHOLDER_IP),
    });

    const githubRole = (name: GithubRoleName) =>
      new iam.Role(this, name, {
        roleName: `quizhub-${name}`,
        assumedBy: new iam.WebIdentityPrincipal(provider.oidcProviderArn, {
          StringEquals: {
            [`${GITHUB_OIDC_HOST}:aud`]: STS_AUDIENCE,
            [`${GITHUB_OIDC_HOST}:sub`]: GITHUB_ROLE_ENVIRONMENTS[name].map(
              (environment) => `${config.github.subjectPrefix}:environment:${environment}`,
            ),
          },
        }),
      });

    this.roles = {
      'gh-images': githubRole('gh-images'),
      'gh-deploy': githubRole('gh-deploy'),
      'gh-permanent': githubRole('gh-permanent'),
      'gh-diff': githubRole('gh-diff'),
      'gh-destroy': githubRole('gh-destroy'),
    };

    for (const repository of this.repositories) {
      repository.grantPullPush(this.roles['gh-images']);
      repository.grant(this.roles['gh-images'], 'ecr:DescribeImages');
    }

    const assumeCdkBootstrapRoles = new iam.PolicyStatement({
      actions: ['sts:AssumeRole'],
      resources: [config.region, config.edgeRegion].flatMap((region) =>
        CDK_BOOTSTRAP_ROLE_KINDS.map(
          (kind) => `arn:aws:iam::${this.account}:role/cdk-${CDK_BOOTSTRAP_QUALIFIER}-${kind}-role-${this.account}-${region}`,
        ),
      ),
    });
    for (const name of ['gh-deploy', 'gh-permanent', 'gh-destroy'] as const) {
      this.roles[name].addToPolicy(assumeCdkBootstrapRoles);
    }

    this.roles['gh-deploy'].addToPolicy(
      new iam.PolicyStatement({
        actions: ['s3:PutObject'],
        resources: [this.resultsBucket.arnForObjects('*')],
      }),
    );
    this.grantDeploy(this.roles['gh-deploy']);
    this.grantAuroraCapacity(this.roles['gh-deploy']);
    this.grantAuroraCapacity(this.roles['gh-destroy']);
    // A Data deploy resets the minimum that a running demo raised, so the workflow raises it again.
    this.grantAuroraCapacity(this.roles['gh-permanent']);
    this.roles['gh-permanent'].addToPolicy(
      new iam.PolicyStatement({
        actions: ['cloudformation:DescribeStacks'],
        resources: [`arn:aws:cloudformation:${this.region}:${this.account}:stack/Services-*/*`],
      }),
    );
    // Shows the changes before anybody approves them, so it may only read.
    this.roles['gh-diff'].addToPolicy(
      new iam.PolicyStatement({
        actions: ['sts:AssumeRole'],
        resources: [config.region, config.edgeRegion].map(
          (region) => `arn:aws:iam::${this.account}:role/cdk-${CDK_BOOTSTRAP_QUALIFIER}-lookup-role-${this.account}-${region}`,
        ),
      }),
    );
    // Running executions are stopped before their services disappear.
    const stateMachineArns = (resource: string, suffix: string) =>
      [GAME_LOOP_ID, PUBLISH_TEMPLATE_ID].map(
        (id) => `arn:aws:states:${this.region}:${this.account}:${resource}:${id}-*${suffix}`,
      );
    this.roles['gh-destroy'].addToPolicy(
      new iam.PolicyStatement({ actions: ['states:ListExecutions'], resources: stateMachineArns('stateMachine', '') }),
    );
    this.roles['gh-destroy'].addToPolicy(
      new iam.PolicyStatement({ actions: ['states:StopExecution'], resources: stateMachineArns('execution', ':*') }),
    );
    // Versions created while an environment runs are unknown to its stack and block its deletion.
    this.roles['gh-destroy'].addToPolicy(
      new iam.PolicyStatement({
        actions: [
          'appconfig:DeleteHostedConfigurationVersion',
          'appconfig:ListConfigurationProfiles',
          'appconfig:ListHostedConfigurationVersions',
        ],
        resources: [`arn:aws:appconfig:${this.region}:${this.account}:application/*`],
      }),
    );
    this.roles['gh-destroy'].addToPolicy(
      new iam.PolicyStatement({
        actions: ['cloudformation:ListStacks', 'cloudformation:DescribeStacks'],
        resources: ['*'],
      }),
    );

    new CfnOutput(this, 'HostedZoneId', { value: this.zone.hostedZoneId });
    new CfnOutput(this, 'NameServers', { value: Fn.join(',', this.zone.hostedZoneNameServers!) });
    new CfnOutput(this, FOUNDATION_OUTPUT.resultsBucketName, { value: this.resultsBucket.bucketName });
    for (const [name, role] of Object.entries(this.roles)) {
      new CfnOutput(this, `${name}-arn`, { value: role.roleArn });
    }
  }

  /** What `up` does besides deploying: deployment guard, one-off tasks. */
  private grantDeploy(role: iam.Role) {
    const arn = (service: string, resource: string) => `arn:aws:${service}:${this.region}:${this.account}:${resource}`;
    const allow = (actions: string[], resources: string[], conditions?: iam.PolicyStatementProps['conditions']) =>
      role.addToPolicy(new iam.PolicyStatement({ actions, resources, conditions }));

    allow(['cloudformation:DescribeStacks'], [
      arn('cloudformation', `stack/${SERVICES_STACK_PREFIX}*/*`),
      arn('cloudformation', 'stack/Network/*'),
    ]);
    allow(['states:ListExecutions'], [arn('states', `stateMachine:${GAME_LOOP_ID}-*`)]);
    allow(['ecs:RunTask'], ONE_OFF_TASK_IDS.map((id) => arn('ecs', `task-definition/${taskFamily('*', id)}:*`)));
    allow(['ecs:DescribeTasks', 'ecs:StopTask'], [arn('ecs', `task/${SERVICES_STACK_PREFIX}*/*`)]);
    allow(
      ['iam:PassRole'],
      ONE_OFF_TASK_IDS.map((id) => `arn:aws:iam::${this.account}:role/${SERVICES_STACK_PREFIX}*-${id}*`),
      { StringEquals: { 'iam:PassedToService': 'ecs-tasks.amazonaws.com' } },
    );
  }

  private grantAuroraCapacity(role: iam.Role) {
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ['rds:DescribeDBClusters', 'rds:ModifyDBCluster'],
        resources: [`arn:aws:rds:${this.region}:${this.account}:cluster:${AURORA_CLUSTER_ID}`],
      }),
    );
  }
}
