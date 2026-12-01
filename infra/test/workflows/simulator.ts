import jsonata from 'jsonata';

type Json = any;

export class StateError extends Error {
  constructor(
    readonly error: string,
    readonly cause = '',
  ) {
    super(`${error} ${cause}`);
  }
}

export interface TaskCall {
  readonly state: string;
  readonly resource: string;
  readonly args: Json;
  readonly timeoutSeconds: number;
}

export interface Execution {
  readonly calls: TaskCall[];
  readonly path: string[];
  readonly status: 'SUCCEEDED' | 'FAILED';
  readonly error?: string;
}

/** Answers a task call, or throws a `StateError`. */
export type TaskHandler = (call: TaskCall) => Json;

const STATE_MACHINE_ID = 'arn:aws:states:eu-central-1:123456789012:stateMachine:machine';
export const EXECUTION_ID = 'arn:aws:states:eu-central-1:123456789012:execution:machine:run';

/** Evaluates every `{% %}` expression inside a value, like Step Functions does. */
export const evaluate = async (value: Json, variables: Json, states: Json): Promise<Json> => {
  if (typeof value === 'string') {
    const match = /^\{%([\s\S]*)%\}$/.exec(value);
    if (!match) return value;
    const result = await jsonata(match[1]).evaluate({}, { ...variables, states });
    if (result === undefined) throw new StateError('States.QueryEvaluationError', value);
    return JSON.parse(JSON.stringify(result));
  }
  if (Array.isArray(value)) return Promise.all(value.map((item) => evaluate(item, variables, states)));
  if (value && typeof value === 'object') {
    const entries = Object.entries(value).map(async ([key, item]) => [key, await evaluate(item, variables, states)]);
    return Object.fromEntries(await Promise.all(entries));
  }
  return value;
};

/** Reserved names match like in Step Functions; every other name only matches itself. */
const matches = (errorEquals: string[], error: string) =>
  errorEquals.some(
    (name) => name === error || name === 'States.ALL' || (name === 'States.TaskFailed' && error !== 'States.Timeout'),
  );

/** Runs a JSONata state machine, including retries but without waiting. */
export const simulate = async (definition: Json, input: Json, handler: TaskHandler): Promise<Execution> => {
  const calls: TaskCall[] = [];
  const path: string[] = [];
  let tokens = 0;

  const runScope = async (scope: Json, scopeInput: Json, outer: Json): Promise<Json> => {
    const variables = { ...outer };
    let name = scope.StartAt;
    let current = scopeInput;
    for (;;) {
      const state = scope.States[name];
      path.push(name);
      tokens += 1;
      const states: Json = {
        input: current,
        context: {
          Execution: { Id: EXECUTION_ID },
          StateMachine: { Id: STATE_MACHINE_ID },
          Task: { Token: `token-${tokens}` },
        },
      };
      const apply = async (assign: Json, output: Json, fallback: Json) => {
        const assigned = assign ? await evaluate(assign, variables, states) : {};
        const next = output === undefined ? fallback : await evaluate(output, variables, states);
        Object.assign(variables, assigned);
        return next;
      };
      try {
        const result = await runWithRetries(name, state, states, variables);
        if (state.Type === 'Choice') {
          name = result;
          continue;
        }
        states.result = result;
        current = await apply(state.Assign, state.Output, result);
        if (state.Type === 'Succeed' || state.End) return current;
        name = state.Next;
      } catch (error) {
        if (!(error instanceof StateError)) throw error;
        const catcher = (state.Catch ?? []).find(({ ErrorEquals }: Json) => matches(ErrorEquals, error.error));
        if (!catcher) throw error;
        states.errorOutput = { Error: error.error, Cause: error.cause };
        current = await apply(catcher.Assign, catcher.Output, states.errorOutput);
        name = catcher.Next;
      }
    }
  };

  const runWithRetries = async (name: string, state: Json, states: Json, variables: Json): Promise<Json> => {
    const attempts = new Map<Json, number>();
    for (;;) {
      try {
        return await runState(name, state, states, variables);
      } catch (error) {
        if (!(error instanceof StateError)) throw error;
        // Only the first matching retrier counts, and each has its own number of attempts.
        const retrier = (state.Retry ?? []).find(({ ErrorEquals }: Json) => matches(ErrorEquals, error.error));
        const used = attempts.get(retrier) ?? 0;
        if (!retrier || used >= (retrier.MaxAttempts ?? 3)) throw error;
        attempts.set(retrier, used + 1);
      }
    }
  };

  const runState = async (name: string, state: Json, states: Json, variables: Json): Promise<Json> => {
    switch (state.Type) {
      case 'Pass':
      case 'Wait':
      case 'Succeed':
        return states.input;
      case 'Fail':
        throw new StateError(state.Error, state.Cause);
      case 'Choice': {
        for (const { Condition, Next } of state.Choices) {
          const condition = await evaluate(Condition, variables, states);
          if (typeof condition !== 'boolean') throw new StateError('States.QueryEvaluationError', Condition);
          if (condition) return Next;
        }
        return state.Default;
      }
      case 'Task': {
        const call = {
          state: name,
          resource: state.Resource,
          args: await evaluate(state.Arguments, variables, states),
          timeoutSeconds: await evaluate(state.TimeoutSeconds, variables, states),
        };
        calls.push(call);
        return handler(call) ?? {};
      }
      case 'Map': {
        const results = [];
        for (const item of await evaluate(state.Items, variables, states)) {
          results.push(await runScope(state.ItemProcessor, item, variables));
        }
        return results;
      }
      case 'Parallel': {
        const branchInput = state.Arguments ? await evaluate(state.Arguments, variables, states) : states.input;
        const results = [];
        for (const branch of state.Branches) results.push(await runScope(branch, branchInput, variables));
        return results;
      }
      default:
        throw new Error(`unsupported state type ${state.Type}`);
    }
  };

  try {
    await runScope(definition, input, {});
    return { calls, path, status: 'SUCCEEDED' };
  } catch (error) {
    if (!(error instanceof StateError)) throw error;
    return { calls, path, status: 'FAILED', error: error.error };
  }
};

/** All states of a definition with their scope, including nested ones. */
export const allStates = (scope: Json): { name: string; state: Json; siblings: string[] }[] =>
  Object.entries<Json>(scope.States).flatMap(([name, state]) => [
    { name, state, siblings: Object.keys(scope.States) },
    ...(state.ItemProcessor ? allStates(state.ItemProcessor) : []),
    ...(state.Branches ?? []).flatMap(allStates),
  ]);

/** All JSONata expressions inside a value. */
export const expressions = (value: Json): string[] => {
  if (typeof value === 'string') return /^\{%[\s\S]*%\}$/.test(value) ? [value.slice(2, -2)] : [];
  if (value && typeof value === 'object') return Object.values(value).flatMap(expressions);
  return [];
};
