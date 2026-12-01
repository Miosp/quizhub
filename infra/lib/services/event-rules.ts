import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { Construct } from 'constructs';
import { MEDIA_PREFIX } from '../data-names';
import { Functions } from './functions';
import { Messaging } from './messaging';

const EVENT_SOURCE_PREFIX = 'quizhub.';

export interface EventRulesProps {
  readonly messaging: Messaging;
  readonly functions: Functions;
  readonly clusterArn: string;
  readonly mediaBucketName: string;
}

/** Events that Lambda functions react to. Rules without a bus match the events of AWS services. */
export class EventRules extends Construct {
  constructor(scope: Construct, id: string, props: EventRulesProps) {
    super(scope, id);
    const { functions } = props;
    const { bus, eventDeadLetters } = props.messaging;

    const rule = (constructId: string, rust: lambda.IFunction, eventPattern: events.EventPattern, eventBus?: events.IEventBus) =>
      new events.Rule(this, constructId, {
        eventBus,
        eventPattern,
        targets: [new targets.LambdaFunction(rust, { deadLetterQueue: eventDeadLetters })],
      });

    rule('GameFinished', functions.stats, { source: ['quizhub.game'], detailType: ['GameFinished'] }, bus);
    rule('ImageUploaded', functions.imageResize, {
      source: ['aws.s3'],
      detailType: ['Object Created'],
      detail: {
        bucket: { name: [props.mediaBucketName] },
        object: { key: events.Match.prefix(MEDIA_PREFIX.uploads) },
      },
    });

    rule('LogDomainEvents', functions.activityLog, { source: events.Match.prefix(EVENT_SOURCE_PREFIX) }, bus);
    rule('LogTaskChanges', functions.activityLog, {
      source: ['aws.ecs'],
      detailType: ['ECS Task State Change'],
      detail: { clusterArn: [props.clusterArn], lastStatus: ['RUNNING', 'STOPPED'] },
    });
    rule('LogBackups', functions.activityLog, {
      source: ['aws.backup'],
      detailType: ['Backup Job State Change', 'Restore Job State Change'],
    });
    rule('LogConfigurationChanges', functions.activityLog, { source: ['aws.appconfig'] });
  }
}
