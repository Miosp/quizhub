import { Duration, RemovalPolicy } from 'aws-cdk-lib';
import * as events from 'aws-cdk-lib/aws-events';
import * as scheduler from 'aws-cdk-lib/aws-scheduler';
import * as schedulerTargets from 'aws-cdk-lib/aws-scheduler-targets';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';

const MAX_RECEIVE_COUNT = 3;
const COMMAND_VISIBILITY_TIMEOUT = Duration.seconds(60);
const DEAD_LETTER_RETENTION = Duration.days(14);
/** Rare enough for the database to pause in between. */
const SWEEP_INTERVAL = Duration.minutes(20);

export class Messaging extends Construct {
  readonly bus: events.EventBus;
  readonly libraryCommands: sqs.Queue;
  readonly libraryDeadLetters: sqs.Queue;
  /** Events and scheduled messages that could not be delivered or processed. */
  readonly eventDeadLetters: sqs.Queue;

  constructor(scope: Construct, id: string) {
    super(scope, id);

    this.bus = new events.EventBus(this, 'Bus');
    this.bus.applyRemovalPolicy(RemovalPolicy.DESTROY);

    this.libraryDeadLetters = this.deadLetterQueue('LibraryDeadLetters');
    this.eventDeadLetters = this.deadLetterQueue('EventDeadLetters');
    this.libraryCommands = new sqs.Queue(this, 'LibraryCommands', {
      enforceSSL: true,
      visibilityTimeout: COMMAND_VISIBILITY_TIMEOUT,
      deadLetterQueue: { queue: this.libraryDeadLetters, maxReceiveCount: MAX_RECEIVE_COUNT },
    });

    new scheduler.Schedule(this, 'LibrarySweep', {
      schedule: scheduler.ScheduleExpression.rate(SWEEP_INTERVAL),
      target: new schedulerTargets.SqsSendMessage(this.libraryCommands, {
        input: scheduler.ScheduleTargetInput.fromObject({ command: 'Sweep', payload: {} }),
        deadLetterQueue: this.eventDeadLetters,
        maxEventAge: SWEEP_INTERVAL,
      }),
    });
  }

  private deadLetterQueue(id: string) {
    return new sqs.Queue(this, id, { enforceSSL: true, retentionPeriod: DEAD_LETTER_RETENTION });
  }
}
