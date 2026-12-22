import { GAME_LOOP, GAME_MIN_TASKS, MIN_TASKS, SERVICES, WEB_TARGET_GROUP_ARN } from './definitions';
import { EXECUTION_ID, Execution, StateError, TaskCall, TaskHandler, simulate } from './simulator';

const GAME_ID = 'b0c1';
const QUESTIONS = 2;
const ANSWER_WINDOW_MS = 10_000;
const REVEAL_MS = 4_500;
const CONDITION_FAILED = 'DynamoDb.ConditionalCheckFailedException';

const event = (questionCount = QUESTIONS) => ({
  source: 'quizhub.game',
  detail: { gameId: GAME_ID, questionCount, answerWindowMs: ANSWER_WINDOW_MS, revealMs: REVEAL_MS },
});

const READY = { Services: SERVICES.map(() => ({ RunningCount: GAME_MIN_TASKS })) };
const targets = (healthy: number, other = 0) => ({
  TargetHealthDescriptions: [
    ...Array.from({ length: healthy }, () => ({ TargetHealth: { State: 'healthy' } })),
    ...Array.from({ length: other }, () => ({ TargetHealth: { State: 'initial' } })),
  ],
});
const HEALTHY = targets(GAME_MIN_TASKS);

const ALONE = { Executions: [{ ExecutionArn: EXECUTION_ID }] };
const NOT_ALONE = { Executions: [...ALONE.Executions, { ExecutionArn: `${EXECUTION_ID}-other` }] };
const API_ERROR = 'ApplicationAutoScaling.ValidationException';

/** All waits end with a timeout, except for the start, unless `overrides` answer differently. */
const handler =
  (overrides: Record<string, (call: TaskCall, count: number) => unknown> = {}): TaskHandler => {
    const counts: Record<string, number> = {};
    return (call) => {
      counts[call.state] = (counts[call.state] ?? 0) + 1;
      const override = overrides[call.state];
      if (override) return override(call, counts[call.state]);
      if (call.state === 'CheckCapacity') return READY;
      if (call.state === 'CheckTargets') return HEALTHY;
      if (call.state === 'CheckOtherGames') return ALONE;
      if (['OpenQuestion', 'CloseQuestion'].includes(call.state)) throw new StateError('States.Timeout');
      return {};
    };
  };

const fail = (error: string) => () => {
  throw new StateError(error);
};

const callsOf = ({ calls }: Execution, state: string) => calls.filter((call) => call.state === state);

const minimums = (execution: Execution, state: string) =>
  callsOf(execution, state).map(({ args }) => [args.ResourceId, args.MinCapacity]);

const eventsOf = ({ calls }: Execution) =>
  calls.flatMap(({ args }) => (args.Entries ?? []).map(({ DetailType }: { DetailType: string }) => DetailType));

const expectRestored = (execution: Execution) =>
  expect(minimums(execution, 'RestoreMinimum')).toEqual(SERVICES.map((name) => [`service/cluster/${name}`, MIN_TASKS]));

describe('a normal game', () => {
  let execution: Execution;
  beforeAll(async () => {
    execution = await simulate(GAME_LOOP, event(), handler());
  });

  test('plays every question in order', () => {
    expect(execution.status).toBe('SUCCEEDED');
    const steps = ['OpenQuestion', 'ScoreRound', 'CloseQuestion'];
    expect(execution.path.filter((name) => [...steps, 'AwaitInFlightAnswers'].includes(name))).toEqual(
      Array(QUESTIONS).fill(['OpenQuestion', 'AwaitInFlightAnswers', 'ScoreRound', 'CloseQuestion']).flat(),
    );
    expect(callsOf(execution, 'ScoreRound').map(({ args }) => args.Payload)).toEqual([
      { gameId: GAME_ID, questionIndex: 0 },
      { gameId: GAME_ID, questionIndex: 1 },
    ]);
  });

  test('claims the game for this execution first', () => {
    const [claim] = execution.calls;
    expect(claim.state).toBe('Claim');
    expect(claim.args).toMatchObject({
      TableName: 'game',
      Key: { pk: { S: `GAME#${GAME_ID}` }, sk: { S: 'META' } },
      ExpressionAttributeValues: { ':execution': { S: expect.stringContaining(':execution:') } },
    });
    expect(claim.args.ConditionExpression).toContain('attribute_not_exists(loopExecution)');
  });

  test('raises the minimum before the start and restores it at the end', () => {
    expect(minimums(execution, 'RaiseMinimum')).toEqual(
      SERVICES.map((name) => [`service/cluster/${name}`, GAME_MIN_TASKS]),
    );
    expect(execution.path.indexOf('RaiseMinimum')).toBeLessThan(execution.path.indexOf('AwaitStart'));
    expectRestored(execution);
  });

  test('opens the first question from the lobby and later ones from the previous question', () => {
    const [first, second] = callsOf(execution, 'OpenQuestion').map(({ args }) => args);
    const APPLIED = '(phase = :open AND questionIndex = :index)';
    expect(first.ConditionExpression).toBe(`attribute_exists(pk) AND (phase = :from OR ${APPLIED})`);
    expect(first.ExpressionAttributeValues).toMatchObject({ ':from': { S: 'lobby' }, ':index': { N: '0' } });
    expect(first.ExpressionAttributeValues).not.toHaveProperty(':previous');
    expect(second.ConditionExpression).toBe(
      `attribute_exists(pk) AND ((phase = :from AND questionIndex = :previous) OR ${APPLIED})`,
    );
    expect(second.ExpressionAttributeValues).toMatchObject({
      ':from': { S: 'closed' },
      ':index': { N: '1' },
      ':previous': { N: '0' },
    });
  });

  test.each([
    ['OpenQuestion', ANSWER_WINDOW_MS, 10],
    ['CloseQuestion', REVEAL_MS, 5],
  ])('%s ends when its time is over', (state, duration, timeoutSeconds) => {
    for (const call of callsOf(execution, state)) {
      const values = call.args.ExpressionAttributeValues;
      expect(values[':now'].N).toMatch(/^\d{13}$/);
      expect(Number(values[':end'].N) - Number(values[':now'].N)).toBe(duration);
      expect(call.timeoutSeconds).toBe(timeoutSeconds);
      expect(values[':token'].S).toMatch(/^token-/);
    }
  });

  test('a repeated close of the same question stores its new token', () => {
    expect(callsOf(execution, 'CloseQuestion')[0].args.ConditionExpression).toBe(
      'attribute_exists(pk) AND phase IN (:open, :closed) AND questionIndex = :index',
    );
  });

  test('uses every attribute value, since DynamoDB rejects unused ones', () => {
    for (const { args } of execution.calls.filter(({ resource }) => resource.includes('updateItem'))) {
      const text = `${args.UpdateExpression} ${args.ConditionExpression}`;
      const used = new Set(text.match(/:\w+/g));
      expect([...used].sort()).toEqual(Object.keys(args.ExpressionAttributeValues).sort());
    }
  });

  test('reports the result once', () => {
    expect(eventsOf(execution)).toEqual(['GameFinished']);
    expect(callsOf(execution, 'EmitGameFinished')[0].args).toEqual({
      Entries: [
        { EventBusName: 'bus', Source: 'quizhub.game', DetailType: 'GameFinished', Detail: { gameId: GAME_ID } },
      ],
    });
  });
});

test('a duplicate event ends silently', async () => {
  const execution = await simulate(GAME_LOOP, event(), handler({ Claim: fail(CONDITION_FAILED) }));
  expect(execution.status).toBe('SUCCEEDED');
  expect(execution.calls.map(({ state }) => state)).toEqual(['Claim']);
});

test.each(['Claim', 'AwaitStart'])('%s outlasts the write conflicts of a long join storm', async (state) => {
  const conflicts = 20;
  const storm = (_: TaskCall, count: number) => {
    if (count <= conflicts) throw new StateError('DynamoDb.TransactionConflictException');
    return {};
  };
  const execution = await simulate(GAME_LOOP, event(), handler({ [state]: storm }));
  expect(execution.status).toBe('SUCCEEDED');
  expect(eventsOf(execution)).toEqual(['GameFinished']);
});

test('skipping a question or its reveal continues the game', async () => {
  const skip = () => ({});
  const execution = await simulate(GAME_LOOP, event(), handler({ OpenQuestion: skip, CloseQuestion: skip }));
  expect(execution.status).toBe('SUCCEEDED');
  expect(callsOf(execution, 'ScoreRound')).toHaveLength(QUESTIONS);
});

test('a single question is played', async () => {
  const execution = await simulate(GAME_LOOP, event(1), handler());
  expect(callsOf(execution, 'OpenQuestion')).toHaveLength(1);
});

test('a host who pressed Start early is not waited for', async () => {
  const execution = await simulate(GAME_LOOP, event(), handler({ AwaitStart: fail(CONDITION_FAILED) }));
  expect(execution.status).toBe('SUCCEEDED');
  expect(eventsOf(execution)).toEqual(['GameFinished']);
});

test('waits for the capacity, but not forever', async () => {
  const notReady = { Services: SERVICES.map((_, index) => ({ RunningCount: index === 0 ? 1 : GAME_MIN_TASKS })) };
  const eventually = await simulate(
    GAME_LOOP,
    event(),
    handler({ CheckCapacity: (_, count) => (count < 3 ? notReady : READY) }),
  );
  expect(callsOf(eventually, 'CheckCapacity')).toHaveLength(3);

  const never = await simulate(GAME_LOOP, event(), handler({ CheckCapacity: () => notReady }));
  expect(callsOf(never, 'CheckCapacity').length).toBeLessThan(60);
  expect(never.status).toBe('SUCCEEDED');
});

test('waits until the load balancer sends traffic to the new web tasks', async () => {
  const starting = targets(GAME_MIN_TASKS - 1, 1);
  const execution = await simulate(
    GAME_LOOP,
    event(),
    handler({ CheckTargets: (_, count) => (count < 3 ? starting : HEALTHY) }),
  );
  expect(callsOf(execution, 'CheckTargets').map(({ args }) => args.TargetGroupArn)).toEqual(
    Array(3).fill(WEB_TARGET_GROUP_ARN),
  );
  expect(callsOf(execution, 'CheckCapacity')).toHaveLength(3);
  expect(execution.status).toBe('SUCCEEDED');

  const never = await simulate(GAME_LOOP, event(), handler({ CheckTargets: () => starting }));
  expect(callsOf(never, 'CheckTargets').length).toBeLessThan(60);
  expect(never.status).toBe('SUCCEEDED');
});

test.each([
  ['it cannot be claimed', { Claim: fail('DynamoDb.ValidationException') }],
  ['the host never starts', { AwaitStart: fail('States.Timeout') }],
  ['scoring keeps failing', { ScoreRound: fail('HandlerError') }],
  ['the phase was changed by someone else', { OpenQuestion: fail(CONDITION_FAILED) }],
])('the game is aborted when %s', async (_, overrides) => {
  const execution = await simulate(GAME_LOOP, event(), handler(overrides));
  expect(execution.status).toBe('FAILED');
  expect(execution.error).toBe('GameAborted');
  expect(eventsOf(execution)).toEqual(['GameAborted']);
  expectRestored(execution);
});

test('a game is not aborted while another execution runs it', async () => {
  const execution = await simulate(GAME_LOOP, event(), handler({ AwaitStart: fail('States.Timeout') }));
  const [{ args }] = callsOf(execution, 'AbortGame');
  expect(args.ConditionExpression).toContain(
    'AND (attribute_not_exists(loopExecution) OR loopExecution = :execution)',
  );
  expect(args.ExpressionAttributeValues).toEqual({
    ':aborted': { S: 'aborted' },
    ':finished': { S: 'finished' },
    ':execution': { S: EXECUTION_ID },
  });
});

test('a finished game is never reported as aborted', async () => {
  const execution = await simulate(
    GAME_LOOP,
    event(),
    handler({ EmitGameFinished: fail('EventBridge.InternalException'), AbortGame: fail(CONDITION_FAILED) }),
  );
  expect(eventsOf(execution)).not.toContain('GameAborted');
  expectRestored(execution);
});

test.each(['AbortGame', 'EmitGameAborted'])('capacity is restored even if %s fails', async (state) => {
  const execution = await simulate(
    GAME_LOOP,
    event(),
    handler({ AwaitStart: fail('States.Timeout'), [state]: fail('DynamoDb.ValidationException') }),
  );
  expectRestored(execution);
});

test.each(['RaiseMinimum', 'CheckCapacity', 'CheckTargets'])('the game is played when %s fails', async (state) => {
  const execution = await simulate(GAME_LOOP, event(), handler({ [state]: fail(API_ERROR) }));
  expect(execution.status).toBe('SUCCEEDED');
  expect(eventsOf(execution)).toEqual(['GameFinished']);
  expectRestored(execution);
});

test.each(['HandlerError', 'Sandbox.Timedout', 'States.Timeout', 'Lambda.TooManyRequestsException'])(
  'scoring is repeated after %s',
  async (error) => {
    const once = (_: TaskCall, count: number) => {
      if (count === 1) throw new StateError(error);
      return {};
    };
    const execution = await simulate(GAME_LOOP, event(), handler({ ScoreRound: once }));
    expect(execution.status).toBe('SUCCEEDED');
    expect(callsOf(execution, 'ScoreRound')).toHaveLength(QUESTIONS + 1);
  },
);

describe('overlapping games', () => {
  test('capacity is kept for another running game', async () => {
    const execution = await simulate(GAME_LOOP, event(), handler({ CheckOtherGames: () => NOT_ALONE }));
    expect(execution.status).toBe('SUCCEEDED');
    expect(callsOf(execution, 'RestoreMinimum')).toEqual([]);
    expect(callsOf(execution, 'CheckOtherGames')).toHaveLength(2);
    expect(callsOf(execution, 'CheckOtherGames')[0].args).toEqual({
      StateMachineArn: expect.stringContaining(':stateMachine:'),
      StatusFilter: 'RUNNING',
    });
  });

  test('a game that ends at the same time is noticed', async () => {
    const execution = await simulate(
      GAME_LOOP,
      event(),
      handler({ CheckOtherGames: (_, count) => (count === 1 ? NOT_ALONE : ALONE) }),
    );
    expectRestored(execution);
  });

  test('capacity is restored when the other games cannot be listed', async () => {
    const execution = await simulate(GAME_LOOP, event(), handler({ CheckOtherGames: fail('Sfn.SfnException') }));
    expectRestored(execution);
  });

  test('an aborted game keeps the capacity of another one and still counts as failed', async () => {
    const execution = await simulate(
      GAME_LOOP,
      event(),
      handler({ AwaitStart: fail('States.Timeout'), CheckOtherGames: () => NOT_ALONE }),
    );
    expect(execution.error).toBe('GameAborted');
    expect(callsOf(execution, 'RestoreMinimum')).toEqual([]);
  });
});

test('one service that cannot be restored does not affect the others, but is reported', async () => {
  const execution = await simulate(
    GAME_LOOP,
    event(),
    handler({
      RestoreMinimum: ({ args }) => {
        if (args.ResourceId.endsWith('/web')) throw new StateError(API_ERROR);
        return {};
      },
    }),
  );
  expect(new Set(minimums(execution, 'RestoreMinimum').map(([id]) => id)).size).toBe(SERVICES.length);
  expect(execution.error).toBe('CapacityNotRestored');
});
