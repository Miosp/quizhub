export interface GithubConfig {
  /**
   * Prefix of the OIDC `sub` claim. Repositories created after 2026-07-15 use the
   * immutable format `repo:<owner>@<ownerId>/<repo>@<repoId>`; read it with
   * `gh api repos/<owner>/<repo>/actions/oidc/customization/sub`.
   */
  readonly subjectPrefix: string;
}

/**
 * Identifiers of deployed resources, filled in after the stack that outputs them is deployed.
 * A stack whose inputs are missing is left out of the app.
 */
export interface DeployedIdentifiers {
  /** `HostedZoneId` output of `Foundation`. */
  readonly hostedZoneId?: string;
  /** `OriginCertificateArn` output of `Certs`. */
  readonly originCertificateArn?: string;
  /** `AuthCertificateArn` output of `CertsEdge`. */
  readonly authCertificateArn?: string;
  /** `PlayCertificateArn` output of `CertsEdge`. */
  readonly playCertificateArn?: string;
}

export interface ProjectConfig {
  readonly account: string;
  readonly region: string;
  readonly availabilityZones: readonly string[];
  /** AWS-managed list `com.amazonaws.global.cloudfront.origin-facing` of `region`. */
  readonly cloudfrontPrefixListId: string;
  /** Only for CloudFront and Cognito certificates, which AWS requires in us-east-1. */
  readonly edgeRegion: string;
  readonly zoneName: string;
  readonly github: GithubConfig;
  readonly imageRepositories: readonly string[];
  readonly deployed: DeployedIdentifiers;
  /**
   * Whether hosts can sign in with passkeys. They are bound to the custom domain; if Cognito does not
   * accept that before the domain exists, deploy once without them.
   */
  readonly passkeys: boolean;
  /**
   * Whether `DataProtection` contains the restore validator. A deployment then needs its binary,
   * so it stays off until the binary exists.
   */
  readonly restoreValidator: boolean;
  /**
   * Whether Cognito sends mail through SES from the project domain. SES delivers only to verified
   * addresses until the account has production access, so this stays off until then.
   */
  readonly mailFromOwnDomain: boolean;
}

export const PROJECT_TAG = 'quizhub';

export const CONFIG: ProjectConfig = {
  account: '066690795187',
  region: 'eu-central-1',
  availabilityZones: ['eu-central-1a', 'eu-central-1b', 'eu-central-1c'],
  cloudfrontPrefixListId: 'pl-a3a144ca',
  edgeRegion: 'us-east-1',
  zoneName: 'quizhub.ludwina.top',
  github: {
    subjectPrefix: 'repo:Miosp@30725330/quizhub@1473746680',
  },
  imageRepositories: ['game', 'library', 'hosts', 'web', 'migrate', 'loadgen'],
  deployed: {
    hostedZoneId: 'Z07374902HGSPIBQOEWSD',
    originCertificateArn: 'arn:aws:acm:eu-central-1:066690795187:certificate/515a7882-dabf-4723-bb85-b8534458816a',
    authCertificateArn: 'arn:aws:acm:us-east-1:066690795187:certificate/74bdf7a3-86e0-4cf9-bac5-f2be5247a0c6',
    playCertificateArn: 'arn:aws:acm:us-east-1:066690795187:certificate/0f0ac2ba-db82-4759-8bb9-1cd7b6c9ca69',
  },
  passkeys: true,
  restoreValidator: false,
  mailFromOwnDomain: false,
};
