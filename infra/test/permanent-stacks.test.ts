import { Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { ALL_DEPLOYED, HOSTED_ZONE_ID, actionsOf, identityStatements, lambdaArtifacts, synthStacks } from './fixtures';

const WITHOUT_INPUTS = ['Foundation', 'Network', 'Data', 'DataProtection'];
const WITH_ZONE = [...WITHOUT_INPUTS, 'Certs', 'CertsEdge'];
const ALL = [...WITH_ZONE, 'Identity'];

const app = synthStacks(ALL_DEPLOYED);

const stacksOf = (scope: ReturnType<typeof synthStacks>) => scope.node.children.filter(Stack.isStack) as Stack[];

const stackNamed = (name: string) => app.node.findChild(name) as Stack;

/** Stacks each stack may import from. */
const ALLOWED_IMPORTS: Record<string, string[]> = { Data: ['Network'] };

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
  for (const action of identityStatements(Template.fromStack(stackNamed(name))).flatMap(actionsOf)) {
    expect(action).not.toContain('*');
  }
});

const BLOCKER = 'DeployBlockedMissingLambdaBinaries';
/** Stacks with functions, and the binaries each needs. */
const FUNCTIONS: Record<string, string[]> = {
  Data: ['aurora-cluster-event', 'aurora-cluster-complete'],
  DataProtection: ['restore-validator'],
};

test.each(ALL.filter((name) => !(name in FUNCTIONS)))('%s can be deployed without Lambda binaries', (name) => {
  expect(Template.fromStack(stackNamed(name)).findParameters('*')).not.toHaveProperty(BLOCKER);
});

test.each(Object.entries(FUNCTIONS))('%s needs the binaries %j', (name, functions) => {
  const stack = (artifacts?: string) =>
    Template.fromStack(synthStacks(ALL_DEPLOYED, artifacts).node.findChild(name) as Stack);
  expect(stack().findParameters('*')).toHaveProperty(BLOCKER);
  expect(stack(lambdaArtifacts(functions)).findParameters('*')).not.toHaveProperty(BLOCKER);
});

test('permanent stacks never refer to per-session stacks', () => {
  for (const name of ALL) {
    const template = Template.fromStack(stackNamed(name)).toJSON();
    expect(JSON.stringify(template)).not.toMatch(/"StackName":"Services/);
  }
});
