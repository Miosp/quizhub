export interface GithubConfig {
  /**
   * Prefix of the OIDC `sub` claim. Repositories created after 2026-07-15 use the
   * immutable format `repo:<owner>@<ownerId>/<repo>@<repoId>`; read it with
   * `gh api repos/<owner>/<repo>/actions/oidc/customization/sub`.
   */
  readonly subjectPrefix: string;
}

export interface ProjectConfig {
  readonly account: string;
  readonly region: string;
  /** Only for CloudFront and Cognito certificates, which AWS requires in us-east-1. */
  readonly edgeRegion: string;
  readonly zoneName: string;
  readonly github: GithubConfig;
  readonly imageRepositories: readonly string[];
}

export const PROJECT_TAG = 'quizhub';

export const CONFIG: ProjectConfig = {
  account: '066690795187',
  region: 'eu-central-1',
  edgeRegion: 'us-east-1',
  zoneName: 'quizhub.ludwina.top',
  github: {
    subjectPrefix: 'repo:Miosp@30725330/quizhub@1473746680',
  },
  imageRepositories: ['game', 'library', 'hosts', 'web', 'migrate', 'loadgen'],
};
