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
  /** `AuthCertificateArn` output of `CertsEdge`. */
  readonly authCertificateArn?: string;
}

export interface ProjectConfig {
  readonly account: string;
  readonly region: string;
  readonly availabilityZones: readonly string[];
  /** Only for CloudFront and Cognito certificates, which AWS requires in us-east-1. */
  readonly edgeRegion: string;
  readonly zoneName: string;
  readonly github: GithubConfig;
  readonly imageRepositories: readonly string[];
  readonly deployed: DeployedIdentifiers;
}

export const PROJECT_TAG = 'quizhub';

export const CONFIG: ProjectConfig = {
  account: '066690795187',
  region: 'eu-central-1',
  availabilityZones: ['eu-central-1a', 'eu-central-1b', 'eu-central-1c'],
  edgeRegion: 'us-east-1',
  zoneName: 'quizhub.ludwina.top',
  github: {
    subjectPrefix: 'repo:Miosp@30725330/quizhub@1473746680',
  },
  imageRepositories: ['game', 'library', 'hosts', 'web', 'migrate', 'loadgen'],
  deployed: {
    hostedZoneId: 'Z07374902HGSPIBQOEWSD',
  },
};
