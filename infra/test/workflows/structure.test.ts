import jsonata from 'jsonata';
import aslValidator from 'asl-validator';
import { GAME_LOOP, PUBLISH_TEMPLATE } from './definitions';
import { allStates, expressions } from './simulator';

describe.each([
  ['GameLoop', GAME_LOOP],
  ['PublishTemplate', PUBLISH_TEMPLATE],
])('%s', (_, definition) => {
  const states = allStates(definition);
  const tasks = states.filter(({ state }) => state.Type === 'Task');

  test('is valid Amazon States Language', () => {
    const { isValid, errorsText } = aslValidator(JSON.parse(JSON.stringify(definition)));
    expect(errorsText()).toBe('');
    expect(isValid).toBe(true);
  });

  test('uses JSONata', () => {
    expect(definition.QueryLanguage).toBe('JSONata');
  });

  test('state names are unique', () => {
    const names = states.map(({ name }) => name);
    expect(new Set(names).size).toBe(names.length);
  });

  test('every transition leads to a state of the same scope', () => {
    for (const { state, siblings } of states) {
      const targets = [
        state.Next,
        state.Default,
        ...(state.Choices ?? []).map(({ Next }: { Next: string }) => Next),
        ...(state.Catch ?? []).map(({ Next }: { Next: string }) => Next),
      ].filter(Boolean);
      for (const target of targets) expect(siblings).toContain(target);
      const isTerminal = state.End === true || ['Succeed', 'Fail'].includes(state.Type);
      expect(isTerminal || targets.length > 0).toBe(true);
    }
  });

  test('every state can be reached', () => {
    const targets = states.flatMap(({ state }) => [
      state.Next,
      state.Default,
      state.ItemProcessor?.StartAt,
      ...(state.Branches ?? []).map(({ StartAt }: { StartAt: string }) => StartAt),
      ...(state.Choices ?? []).map(({ Next }: { Next: string }) => Next),
      ...(state.Catch ?? []).map(({ Next }: { Next: string }) => Next),
    ]);
    for (const { name } of states) expect([definition.StartAt, ...targets]).toContain(name);
  });

  test('every task has a timeout, also when it waits for a task token', () => {
    const waiting = tasks.filter(({ state }) => state.Resource.endsWith('.waitForTaskToken'));
    expect(waiting.length).toBeGreaterThan(2);
    for (const { name, state } of tasks) expect([name, state.TimeoutSeconds]).toEqual([name, expect.anything()]);
  });

  test('every waiting task sends its token', () => {
    for (const { state } of tasks) {
      const sendsToken = JSON.stringify(state.Arguments).includes('$states.context.Task.Token');
      expect(sendsToken).toBe(state.Resource.endsWith('.waitForTaskToken'));
    }
  });

  test('every task is retried', () => {
    for (const { state } of tasks) expect(state.Retry.length).toBeGreaterThan(0);
  });

  test('every expression parses', () => {
    const all = expressions(definition);
    expect(all.length).toBeGreaterThan(10);
    for (const expression of all) expect(() => jsonata(expression)).not.toThrow();
  });
});

describe('GameLoop game item', () => {
  const updates = allStates(GAME_LOOP).filter(({ state }) => state.Resource?.includes('dynamodb:updateItem'));

  test('is only updated if it exists', () => {
    expect(updates).toHaveLength(6);
    for (const { state } of updates) expect(state.Arguments.ConditionExpression).toContain('attribute_exists(pk)');
  });

  test('updates are retried after a conflict with a join', () => {
    for (const { state } of updates) {
      expect(state.Retry[0].ErrorEquals).toContain('DynamoDb.TransactionConflictException');
    }
  });

  test('a failed condition or a timeout is never retried', () => {
    for (const { state } of updates) {
      const retried = state.Retry.flatMap(({ ErrorEquals }: { ErrorEquals: string[] }) => ErrorEquals);
      for (const error of ['DynamoDb.ConditionalCheckFailedException', 'States.Timeout', 'States.ALL', 'States.TaskFailed']) {
        expect(retried).not.toContain(error);
      }
    }
  });
});
