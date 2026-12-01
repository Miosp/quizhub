import { Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { ALL_DEPLOYED, HOSTED_ZONE_ID, synthStacks } from './fixtures';

const WITHOUT_INPUTS = ['Foundation', 'Network', 'Data', 'DataProtection'];
const WITH_ZONE = [...WITHOUT_INPUTS, 'Certs', 'CertsEdge'];
const ALL = [...WITH_ZONE, 'Identity'];

const app = synthStacks(ALL_DEPLOYED);

const stacksOf = (scope: ReturnType<typeof synthStacks>) => scope.node.children.filter(Stack.isStack) as Stack[];

const stackNamed = (name: string) => app.node.findChild(name) as Stack;

/** Stacks each stack may import from. */
const ALLOWED_IMPORTS: Record<string, string[]> = { Data: ['Network'], DataProtection: ['Data'] };

const importsOf = (stack: Stack) => {
  const json = JSON.stringify(Template.fromStack(stack).toJSON());
  expect(json).not.toContain('Fn::ImportValue');
  return [...json.matchAll(/"Fn::GetStackOutput":(\{[^}]*\})/g)].map(([, reference]) => JSON.parse(reference));
};

describe('stack selection', () => {
  test.each([
    ['no identifiers', {}, WITHOUT_INPUTS],
    ['the hosted zone', { hostedZoneId: HOSTED_ZONE_ID }, WITH_ZONE],
    ['all identifiers', ALL_DEPLOYED, ALL],
  ])('with %s', (_, deployed, expected) => {
    expect(stacksOf(synthStacks(deployed)).map((stack) => stack.stackName).sort()).toEqual([...expected].sort());
  });
});

test('synthesis needs no lookups', () => {
  expect(app.synth().manifest.missing ?? []).toEqual([]);
});

test('every stack has an explicit environment', () => {
  for (const stack of stacksOf(app)) {
    expect(stack.account).toBe('066690795187');
    expect(stack.region).toBe(stack.stackName === 'CertsEdge' ? 'us-east-1' : 'eu-central-1');
  }
});

test.each(ALL)('%s imports only from allowed permanent stacks', (name) => {
  const imports = importsOf(stackNamed(name));
  expect([...new Set(imports.map(({ StackName }) => StackName))]).toEqual(ALLOWED_IMPORTS[name] ?? []);
  for (const { Region } of imports) expect(Region).toBe(stackNamed(name).region);
});

test.each(ALL.filter((name) => name !== 'Foundation'))('%s grants no wildcard actions', (name) => {
  const template = Template.fromStack(stackNamed(name));
  const statements = [
    ...Object.values(template.findResources('AWS::IAM::Policy')),
    ...Object.values(template.findResources('AWS::IAM::Role')).flatMap((role) =>
      (role.Properties.Policies ?? []).map((policy: object) => ({ Properties: policy })),
    ),
  ].flatMap((policy) => policy.Properties.PolicyDocument.Statement);
  for (const action of statements.flatMap((statement) => statement.Action)) {
    expect(action).not.toContain('*');
  }
});
