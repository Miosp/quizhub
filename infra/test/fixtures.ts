import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { App, Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { context as featureFlags } from '../cdk.json';
import { CONFIG, DeployedIdentifiers } from '../lib/config';
import { addPermanentStacks } from '../lib/permanent-stacks';
import { EnvironmentName } from '../lib/services/environments';
import { LAMBDA_NAMES } from '../lib/services/names';
import { ServicesStack } from '../lib/services/services-stack';
import { addServicesStack } from '../lib/session-stacks';

export const HOSTED_ZONE_ID = 'Z0000000000000000000';
export const AUTH_CERTIFICATE_ARN = `arn:aws:acm:us-east-1:${CONFIG.account}:certificate/00000000-0000-0000-0000-000000000000`;

export const ORIGIN_CERTIFICATE_ARN = `arn:aws:acm:eu-central-1:${CONFIG.account}:certificate/11111111-1111-1111-1111-111111111111`;
export const PLAY_CERTIFICATE_ARN = `arn:aws:acm:us-east-1:${CONFIG.account}:certificate/22222222-2222-2222-2222-222222222222`;
export const IMAGE_TAG = '0123456789abcdef0123456789abcdef01234567';
/** No binaries, so the functions use the placeholder and the snapshots do not depend on local builds. */
export const NO_ARTIFACTS = path.join(tmpdir(), 'quizhub-no-artifacts');

export const synthStacks = (deployed: DeployedIdentifiers, lambdaArtifactsDir = NO_ARTIFACTS) => {
  const app = new App({ context: featureFlags });
  addPermanentStacks(app, { ...CONFIG, deployed }, lambdaArtifactsDir);
  return app;
};

export const ALL_DEPLOYED: DeployedIdentifiers = {
  hostedZoneId: HOSTED_ZONE_ID,
  originCertificateArn: ORIGIN_CERTIFICATE_ARN,
  authCertificateArn: AUTH_CERTIFICATE_ARN,
  playCertificateArn: PLAY_CERTIFICATE_ARN,
};

export const lambdaArtifacts = (names: readonly string[] = LAMBDA_NAMES) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'quizhub-lambda-'));
  for (const name of names) {
    mkdirSync(path.join(directory, name));
    writeFileSync(path.join(directory, name, 'bootstrap'), `binary of ${name}`);
  }
  return directory;
};

export const servicesStack = (
  env: string,
  { imageTag = IMAGE_TAG as string | undefined, lambdaArtifactsDir = NO_ARTIFACTS } = {},
) => {
  const app = new App({ context: { ...featureFlags, env, ...(imageTag && { imageTag }) } });
  return addServicesStack(app, { ...CONFIG, deployed: ALL_DEPLOYED }, { lambdaArtifactsDir }) as ServicesStack;
};

export const servicesTemplate = (env: EnvironmentName) => Template.fromStack(servicesStack(env));

export interface Statement {
  readonly Effect: string;
  readonly Action: string | string[];
  readonly Resource: unknown;
  readonly Condition?: unknown;
}

/** Statements of all identity policies, including the inline ones of roles. */
export const identityStatements = (template: Template): Statement[] =>
  [
    ...Object.values(template.findResources('AWS::IAM::Policy')),
    ...Object.values(template.findResources('AWS::IAM::Role')).flatMap((role) =>
      (role.Properties.Policies ?? []).map((policy: object) => ({ Properties: policy })),
    ),
  ].flatMap((policy) => policy.Properties.PolicyDocument.Statement);

export const actionsOf = (statement: Statement) => [statement.Action].flat();

export const templateOf = (stackName: string) =>
  Template.fromStack(synthStacks(ALL_DEPLOYED).node.findChild(stackName) as Stack);

export const expectTagged = (template: Template, type: string, tags: Record<string, string>, tagProperty = 'Tags') => {
  const resources = Object.values(template.findResources(type));
  expect(resources.length).toBeGreaterThan(0);
  for (const resource of resources) {
    const actual = resource.Properties[tagProperty];
    const actualTags = Array.isArray(actual)
      ? Object.fromEntries(actual.map(({ Key, Value }: { Key: string; Value: string }) => [Key, Value]))
      : actual;
    expect(actualTags).toMatchObject(tags);
  }
};
