import { CfnOutput, Duration, Fn, RemovalPolicy, Stack, StackProps, Tags } from 'aws-cdk-lib';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';
import { ProjectConfig } from './config';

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
    this.roles['gh-destroy'].addToPolicy(
      new iam.PolicyStatement({
        actions: ['cloudformation:ListStacks', 'cloudformation:DescribeStacks'],
        resources: ['*'],
      }),
    );

    new CfnOutput(this, 'HostedZoneId', { value: this.zone.hostedZoneId });
    new CfnOutput(this, 'NameServers', { value: Fn.join(',', this.zone.hostedZoneNameServers!) });
    new CfnOutput(this, 'ResultsBucketName', { value: this.resultsBucket.bucketName });
    for (const [name, role] of Object.entries(this.roles)) {
      new CfnOutput(this, `${name}-arn`, { value: role.roleArn });
    }
  }
}
