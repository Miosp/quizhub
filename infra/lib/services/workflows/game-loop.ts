import { CONDITION_FAILED, State, catchAll, emitEvent, gameItemUpdate, gameItemWait, invokeLambda, jsonata, sdkCall } from './tasks';

const GAME_EVENT_SOURCE = 'quizhub.game';
const START_TIMEOUT_SECONDS = 3600;
/** Answers sent at the last moment are still being stored when the window ends. */
const IN_FLIGHT_ANSWERS_SECONDS = 1;
const CAPACITY_POLL_SECONDS = 5;
const CAPACITY_MAX_POLLS = 36;
const OTHER_GAME_CHECKS = 2;
const MAX_PAUSE_SECONDS = 30;

export interface GameLoopProps {
  readonly gameTableName: string;
  readonly eventBusName: string;
  readonly scoreRoundArn: string;
  readonly clusterName: string;
  readonly serviceNames: readonly string[];
  readonly minTasks: number;
  readonly gameMinTasks: number;
  /** Players reach the game through these targets, so the game waits until enough of them are healthy. */
  readonly webTargetGroupArn: string;
}

const NOW = '$string($millis())';
const inMillis = (duration: string) => `$string($millis() + ${duration})`;
const inSeconds = (millis: string) => jsonata(`$max([1, $ceil(${millis} / 1000)])`);

/** The second alternative makes a retry of a claim that went through succeed. */
const CLAIMABLE = '(attribute_not_exists(loopExecution) OR loopExecution = :execution)';
const EXECUTION = { S: jsonata('$states.context.Execution.Id') };

const timeoutOrSkip = (next: string) => [{ ErrorEquals: ['States.Timeout'], Next: next }];

/** Runs one game: prepares capacity, waits for the host, plays the questions, restores capacity. */
export const gameLoopDefinition = (props: GameLoopProps) => {
  const { gameTableName, eventBusName } = props;

  const registerMinimum = (minCapacity: number): State => ({
    ...sdkCall('aws-sdk:applicationautoscaling:registerScalableTarget', {
      ServiceNamespace: 'ecs',
      ScalableDimension: 'ecs:service:DesiredCount',
      ResourceId: jsonata(`'service/${props.clusterName}/' & $states.input`),
      MinCapacity: minCapacity,
    }),
    End: true,
  });

  const forEachService = (startAt: string, states: Record<string, State>): State => ({
    Type: 'Map',
    Items: props.serviceNames,
    ItemProcessor: { ProcessorConfig: { Mode: 'INLINE' }, StartAt: startAt, States: states },
    Output: {},
  });

  const questionStates: Record<string, State> = {
    OpenQuestion: {
      ...gameItemWait(
        gameTableName,
        {
          UpdateExpression:
            'SET phase = :open, questionIndex = :index, phaseStartedAt = :now, phaseEndsAt = :end, phaseToken = :token',
          // A repeated write finds its own phase and has to store its new token.
          ConditionExpression: jsonata(
            "$questionIndex = 0 ? 'attribute_exists(pk) AND (phase = :from OR (phase = :open AND questionIndex = :index))' : 'attribute_exists(pk) AND ((phase = :from AND questionIndex = :previous) OR (phase = :open AND questionIndex = :index))'",
          ),
          ExpressionAttributeValues: jsonata(
            `$merge([{
              ':open': {'S': 'open'},
              ':from': {'S': $questionIndex = 0 ? 'lobby' : 'closed'},
              ':index': {'N': $string($questionIndex)},
              ':now': {'N': ${NOW}},
              ':end': {'N': ${inMillis('$answerWindowMs')}},
              ':token': {'S': $states.context.Task.Token}
            }, $questionIndex = 0 ? {} : {':previous': {'N': $string($questionIndex - 1)}}])`,
          ),
        },
        inSeconds('$answerWindowMs'),
      ),
      Catch: timeoutOrSkip('AwaitInFlightAnswers'),
      Next: 'AwaitInFlightAnswers',
    },
    AwaitInFlightAnswers: { Type: 'Wait', Seconds: IN_FLIGHT_ANSWERS_SECONDS, Next: 'ScoreRound' },
    ScoreRound: {
      ...invokeLambda(props.scoreRoundArn, {
        gameId: jsonata('$gameId'),
        questionIndex: jsonata('$questionIndex'),
      }),
      Output: {},
      Next: 'CloseQuestion',
    },
    CloseQuestion: {
      ...gameItemWait(
        gameTableName,
        {
          UpdateExpression: 'SET phase = :closed, phaseStartedAt = :now, phaseEndsAt = :end, phaseToken = :token',
          ConditionExpression: 'attribute_exists(pk) AND phase IN (:open, :closed) AND questionIndex = :index',
          ExpressionAttributeValues: jsonata(
            `{
              ':closed': {'S': 'closed'},
              ':open': {'S': 'open'},
              ':index': {'N': $string($questionIndex)},
              ':now': {'N': ${NOW}},
              ':end': {'N': ${inMillis('$revealMs')}},
              ':token': {'S': $states.context.Task.Token}
            }`,
          ),
        },
        inSeconds('$revealMs'),
      ),
      Catch: timeoutOrSkip('QuestionDone'),
      Next: 'QuestionDone',
    },
    QuestionDone: { Type: 'Succeed', Output: {} },
  };

  const playStates: Record<string, State> = {
    PrepareCapacity: {
      ...forEachService('RaiseMinimum', { RaiseMinimum: { ...registerMinimum(props.gameMinTasks), Output: {} } }),
      Assign: { polls: 0 },
      // A game with too little capacity is better than no game.
      Catch: [catchAll('AwaitStart')],
      Next: 'CheckCapacity',
    },
    CheckCapacity: {
      ...sdkCall('aws-sdk:ecs:describeServices', { Cluster: props.clusterName, Services: props.serviceNames }),
      Assign: {
        polls: jsonata('$polls + 1'),
        ready: jsonata(
          `$count($states.result.Services[RunningCount >= ${props.gameMinTasks}]) = ${props.serviceNames.length}`,
        ),
      },
      Output: {},
      Catch: [catchAll('AwaitStart')],
      Next: 'CheckTargets',
    },
    // A running task gets traffic only after the load balancer's health checks pass.
    CheckTargets: {
      ...sdkCall('aws-sdk:elasticloadbalancingv2:describeTargetHealth', { TargetGroupArn: props.webTargetGroupArn }),
      Assign: {
        healthy: jsonata(
          `$count($states.result.TargetHealthDescriptions[TargetHealth.State = 'healthy']) >= ${props.gameMinTasks}`,
        ),
      },
      Output: {},
      Catch: [catchAll('AwaitStart')],
      Next: 'IsCapacityReady',
    },
    IsCapacityReady: {
      Type: 'Choice',
      Choices: [{ Condition: jsonata(`($ready and $healthy) or $polls >= ${CAPACITY_MAX_POLLS}`), Next: 'AwaitStart' }],
      Default: 'WaitForCapacity',
    },
    WaitForCapacity: { Type: 'Wait', Seconds: CAPACITY_POLL_SECONDS, Next: 'CheckCapacity' },
    AwaitStart: {
      ...gameItemWait(
        gameTableName,
        {
          UpdateExpression: 'SET startToken = :token',
          ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(startRequested)',
          ExpressionAttributeValues: { ':token': { S: jsonata('$states.context.Task.Token') } },
        },
        START_TIMEOUT_SECONDS,
      ),
      // The host pressed Start before the token was stored.
      Catch: [{ ErrorEquals: [CONDITION_FAILED], Next: 'PlayQuestions' }],
      Next: 'PlayQuestions',
    },
    PlayQuestions: {
      Type: 'Map',
      Items: jsonata('[0..$questionCount - 1]'),
      MaxConcurrency: 1,
      ItemProcessor: {
        ProcessorConfig: { Mode: 'INLINE' },
        StartAt: 'StartQuestion',
        States: {
          StartQuestion: {
            Type: 'Pass',
            Assign: { questionIndex: jsonata('$states.input') },
            Output: {},
            Next: 'OpenQuestion',
          },
          ...questionStates,
        },
      },
      Output: {},
      Next: 'FinishGame',
    },
    FinishGame: {
      ...gameItemUpdate(gameTableName, {
        UpdateExpression: 'SET phase = :finished REMOVE phaseToken, startToken',
        ConditionExpression: 'attribute_exists(pk)',
        ExpressionAttributeValues: { ':finished': { S: 'finished' } },
      }),
      Next: 'EmitGameFinished',
    },
    EmitGameFinished: {
      ...emitEvent(eventBusName, GAME_EVENT_SOURCE, 'GameFinished', { gameId: jsonata('$gameId') }),
      End: true,
    },
  };

  return {
    QueryLanguage: 'JSONata',
    StartAt: 'ReadEvent',
    States: {
      ReadEvent: {
        Type: 'Pass',
        Assign: {
          gameId: jsonata('$states.input.detail.gameId'),
          questionCount: jsonata('$states.input.detail.questionCount'),
          answerWindowMs: jsonata('$states.input.detail.answerWindowMs'),
          revealMs: jsonata('$states.input.detail.revealMs'),
          gameAborted: false,
          restoreFailed: false,
          otherGameChecks: 0,
        },
        Output: {},
        Next: 'Claim',
      },
      Claim: {
        ...gameItemUpdate(gameTableName, {
          UpdateExpression: 'SET loopExecution = :execution',
          ConditionExpression: `attribute_exists(pk) AND ${CLAIMABLE}`,
          ExpressionAttributeValues: { ':execution': EXECUTION },
        }),
        Catch: [
          { ErrorEquals: [CONDITION_FAILED], Next: 'DuplicateEvent' },
          catchAll('AbortGame', { gameAborted: true }),
        ],
        Next: 'Play',
      },
      DuplicateEvent: { Type: 'Succeed' },
      Play: {
        Type: 'Parallel',
        Branches: [{ StartAt: 'PrepareCapacity', States: playStates }],
        Output: {},
        Catch: [catchAll('AbortGame', { gameAborted: true })],
        Next: 'CheckOtherGames',
      },
      AbortGame: {
        ...gameItemUpdate(gameTableName, {
          UpdateExpression: 'SET phase = :aborted REMOVE phaseToken, startToken',
          // Without a claim of its own, this execution must not end a game that another one runs.
          ConditionExpression: `attribute_exists(pk) AND NOT phase IN (:finished, :aborted) AND ${CLAIMABLE}`,
          ExpressionAttributeValues: {
            ':aborted': { S: 'aborted' },
            ':finished': { S: 'finished' },
            ':execution': EXECUTION,
          },
        }),
        Catch: [
          { ErrorEquals: [CONDITION_FAILED], Next: 'CheckOtherGames' },
          catchAll('EmitGameAborted'),
        ],
        Next: 'EmitGameAborted',
      },
      EmitGameAborted: {
        ...emitEvent(eventBusName, GAME_EVENT_SOURCE, 'GameAborted', { gameId: jsonata('$gameId') }),
        Catch: [catchAll('CheckOtherGames')],
        Next: 'CheckOtherGames',
      },
      // The last game restores the capacity. Two games that end together both see the other one at first,
      // so each looks again after a random pause.
      CheckOtherGames: {
        ...sdkCall('aws-sdk:sfn:listExecutions', {
          StateMachineArn: jsonata('$states.context.StateMachine.Id'),
          StatusFilter: 'RUNNING',
        }),
        Assign: {
          otherGameChecks: jsonata('$otherGameChecks + 1'),
          lastGame: jsonata(
            '$count($states.result.Executions[ExecutionArn != $states.context.Execution.Id]) = 0',
          ),
        },
        Output: {},
        Catch: [catchAll('RestoreCapacity')],
        Next: 'IsLastGame',
      },
      IsLastGame: {
        Type: 'Choice',
        Choices: [
          { Condition: jsonata('$lastGame'), Next: 'RestoreCapacity' },
          { Condition: jsonata(`$otherGameChecks >= ${OTHER_GAME_CHECKS}`), Next: 'Outcome' },
        ],
        Default: 'WaitForOtherGames',
      },
      WaitForOtherGames: {
        Type: 'Wait',
        Seconds: jsonata(`1 + $floor($random() * ${MAX_PAUSE_SECONDS})`),
        Next: 'CheckOtherGames',
      },
      RestoreCapacity: {
        ...forEachService('RestoreMinimum', {
          RestoreMinimum: {
            ...registerMinimum(props.minTasks),
            Output: { failed: false },
            Catch: [{ ...catchAll('RestoreFailed'), Output: { failed: true } }],
          },
          RestoreFailed: { Type: 'Pass', End: true },
        }),
        Assign: { restoreFailed: jsonata('$count($states.result[failed = true]) > 0') },
        Next: 'Outcome',
      },
      Outcome: {
        Type: 'Choice',
        Choices: [
          { Condition: jsonata('$gameAborted'), Next: 'GameAborted' },
          { Condition: jsonata('$restoreFailed'), Next: 'CapacityNotRestored' },
        ],
        Default: 'GameDone',
      },
      GameDone: { Type: 'Succeed' },
      GameAborted: { Type: 'Fail', Error: 'GameAborted', Cause: 'The game did not run to its end.' },
      CapacityNotRestored: {
        Type: 'Fail',
        Error: 'CapacityNotRestored',
        Cause: 'The minimum number of tasks is still raised for at least one service.',
      },
    },
  };
};
