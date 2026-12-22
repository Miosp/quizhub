export type State = Record<string, unknown>;

/** JSONata expression as Step Functions expects it, on one line. */
export const jsonata = (expression: string) => `{% ${expression.replace(/\s+/g, ' ')} %}`;

const RETRY_BACKOFF = { IntervalSeconds: 1, MaxAttempts: 5, BackoffRate: 2, MaxDelaySeconds: 10, JitterStrategy: 'FULL' };
const API_TIMEOUT_SECONDS = 60;
const LAMBDA_TIMEOUT_SECONDS = 60;

const RETRY_DYNAMODB = [
  // Every join of a player writes the same game item, for as long as players keep joining.
  {
    ErrorEquals: ['DynamoDb.TransactionConflictException'],
    IntervalSeconds: 1,
    MaxAttempts: 25,
    BackoffRate: 1.3,
    MaxDelaySeconds: 3,
    JitterStrategy: 'FULL',
  },
  {
    ErrorEquals: [
      'DynamoDb.ProvisionedThroughputExceededException',
      'DynamoDb.RequestLimitExceededException',
      'DynamoDb.InternalServerErrorException',
      'DynamoDb.SdkClientException',
    ],
    ...RETRY_BACKOFF,
  },
];

export const CONDITION_FAILED = 'DynamoDb.ConditionalCheckFailedException';

/** Every error except a timeout, which has a meaning of its own. */
const RETRY_API = [{ ErrorEquals: ['States.TaskFailed'], ...RETRY_BACKOFF, MaxAttempts: 3 }];

/** All functions can be repeated, so their own errors and timeouts are included. */
const RETRY_LAMBDA = [
  {
    ErrorEquals: [
      'Lambda.ServiceException',
      'Lambda.AWSLambdaException',
      'Lambda.SdkClientException',
      'Lambda.TooManyRequestsException',
      'Lambda.Unknown',
      'HandlerError',
      'Runtime.ExitError',
      'Sandbox.Timedout',
      'States.Timeout',
    ],
    ...RETRY_BACKOFF,
  },
];

export const gameItemUpdate = (tableName: string, args: Record<string, unknown>): State => ({
  Type: 'Task',
  Resource: 'arn:aws:states:::aws-sdk:dynamodb:updateItem',
  Arguments: {
    TableName: tableName,
    Key: { pk: { S: jsonata("'GAME#' & $gameId") }, sk: { S: 'META' } },
    ...args,
  },
  TimeoutSeconds: API_TIMEOUT_SECONDS,
  Output: {},
  Retry: RETRY_DYNAMODB,
});

/** Update that also stores the task token; the state ends with the token or with the timeout. */
export const gameItemWait = (tableName: string, args: Record<string, unknown>, timeoutSeconds: number | string): State => ({
  ...gameItemUpdate(tableName, args),
  Resource: 'arn:aws:states:::aws-sdk:dynamodb:updateItem.waitForTaskToken',
  TimeoutSeconds: timeoutSeconds,
});

export const sdkCall = (resource: string, args: unknown): State => ({
  Type: 'Task',
  Resource: `arn:aws:states:::${resource}`,
  Arguments: args,
  TimeoutSeconds: API_TIMEOUT_SECONDS,
  Retry: RETRY_API,
});

export const emitEvent = (eventBusName: string, source: string, detailType: string, detail: unknown): State => ({
  ...sdkCall('events:putEvents', {
    Entries: [{ EventBusName: eventBusName, Source: source, DetailType: detailType, Detail: detail }],
  }),
  Output: {},
});

export const invokeLambda = (functionArn: string, payload: unknown): State => ({
  Type: 'Task',
  Resource: 'arn:aws:states:::lambda:invoke',
  Arguments: { FunctionName: functionArn, Payload: payload },
  TimeoutSeconds: LAMBDA_TIMEOUT_SECONDS,
  Output: jsonata('$states.result.Payload'),
  Retry: RETRY_LAMBDA,
});

/** Sends a command to a service and waits until the service answers with the task token. */
export const serviceCommand = (queueUrl: string, command: string, payload: unknown, timeoutSeconds: number): State => ({
  Type: 'Task',
  Resource: 'arn:aws:states:::sqs:sendMessage.waitForTaskToken',
  Arguments: {
    QueueUrl: queueUrl,
    MessageBody: { command, taskToken: jsonata('$states.context.Task.Token'), payload },
  },
  TimeoutSeconds: timeoutSeconds,
  Retry: [{ ErrorEquals: ['SQS.SdkClientException', 'SQS.AmazonSQSException'], ...RETRY_BACKOFF }],
});

export const catchAll = (next: string, assign?: Record<string, unknown>) => ({
  ErrorEquals: ['States.ALL'],
  Next: next,
  ...(assign && { Assign: assign }),
});
