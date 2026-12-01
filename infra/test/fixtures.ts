import { App, Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { context as featureFlags } from '../cdk.json';
import { CONFIG, DeployedIdentifiers } from '../lib/config';
import { addPermanentStacks } from '../lib/permanent-stacks';

export const HOSTED_ZONE_ID = 'Z0000000000000000000';
export const AUTH_CERTIFICATE_ARN = `arn:aws:acm:us-east-1:${CONFIG.account}:certificate/00000000-0000-0000-0000-000000000000`;

export const synthStacks = (deployed: DeployedIdentifiers) => {
  const app = new App({ context: featureFlags });
  addPermanentStacks(app, { ...CONFIG, deployed });
  return app;
};

export const ALL_DEPLOYED: DeployedIdentifiers = {
  hostedZoneId: HOSTED_ZONE_ID,
  authCertificateArn: AUTH_CERTIFICATE_ARN,
};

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
