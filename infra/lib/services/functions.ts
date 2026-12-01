import { Duration } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import { MEDIA_PREFIX } from '../data-names';
import { RustFunction, RustFunctionProps } from '../rust-function';
import { Messaging } from './messaging';
import { LambdaName } from './names';
import { PermanentResources } from './permanent-resources';

const IMAGE_MEMORY_MIB = 1024;
const SCORING_TIMEOUT = Duration.seconds(50);

export interface FunctionsProps {
  readonly permanent: PermanentResources;
  readonly messaging: Messaging;
  readonly artifactsDir: string;
}

export class Functions extends Construct {
  readonly scoreRound: RustFunction;
  readonly stats: RustFunction;
  readonly imageResize: RustFunction;
  readonly textCheck: RustFunction;
  readonly imageCheck: RustFunction;
  readonly copyMedia: RustFunction;
  readonly deletePublicMedia: RustFunction;
  readonly activityLog: RustFunction;

  constructor(scope: Construct, id: string, props: FunctionsProps) {
    super(scope, id);
    const { gameTable, activityTable, mediaBucket } = props.permanent;
    const { libraryCommands, eventDeadLetters } = props.messaging;
    const mediaEnvironment = { MEDIA_BUCKET: mediaBucket.bucketName };
    const media = (prefix: string) => mediaBucket.arnForObjects(`${prefix}*`);

    const rustFunction = (constructId: string, name: LambdaName, options: Partial<RustFunctionProps> = {}) =>
      new RustFunction(this, constructId, { name, artifactsDir: props.artifactsDir, ...options });
    const allow = (rust: RustFunction, actions: string[], resources: string[], conditions?: iam.Conditions) =>
      rust.addToRolePolicy(new iam.PolicyStatement({ actions, resources, conditions }));

    this.scoreRound = rustFunction('ScoreRound', 'score-round', {
      environment: { GAME_TABLE: gameTable.tableName },
      timeout: SCORING_TIMEOUT,
    });
    allow(this.scoreRound, ['dynamodb:GetItem', 'dynamodb:Query', 'dynamodb:UpdateItem'], [gameTable.tableArn]);

    this.stats = rustFunction('Stats', 'stats', {
      environment: { GAME_TABLE: gameTable.tableName, LIBRARY_QUEUE_URL: libraryCommands.queueUrl },
      deadLetterQueue: eventDeadLetters,
    });
    allow(this.stats, ['dynamodb:GetItem', 'dynamodb:Query'], [gameTable.tableArn]);
    allow(this.stats, ['sqs:SendMessage'], [libraryCommands.queueArn]);

    this.imageResize = rustFunction('ImageResize', 'image-resize', {
      environment: mediaEnvironment,
      memorySize: IMAGE_MEMORY_MIB,
      deadLetterQueue: eventDeadLetters,
    });
    allow(this.imageResize, ['s3:GetObject'], [media(MEDIA_PREFIX.uploads)]);
    allow(this.imageResize, ['s3:PutObject'], [media(MEDIA_PREFIX.resized)]);

    this.textCheck = rustFunction('TextCheck', 'text-check');

    this.imageCheck = rustFunction('ImageCheck', 'image-check', { environment: mediaEnvironment });
    allow(this.imageCheck, ['s3:GetObject'], [media(MEDIA_PREFIX.resized)]);
    // Without it a missing object is reported as "access denied".
    allow(this.imageCheck, ['s3:ListBucket'], [mediaBucket.bucketArn]);
    allow(this.imageCheck, ['rekognition:DetectModerationLabels'], ['*']);

    this.copyMedia = rustFunction('CopyMedia', 'copy-media', { environment: mediaEnvironment });
    allow(this.copyMedia, ['s3:GetObject'], [media(MEDIA_PREFIX.resized)]);
    allow(this.copyMedia, ['s3:PutObject'], [media(MEDIA_PREFIX.public)]);

    this.deletePublicMedia = rustFunction('DeletePublicMedia', 'delete-public-media', { environment: mediaEnvironment });
    allow(this.deletePublicMedia, ['s3:ListBucket'], [mediaBucket.bucketArn], {
      StringLike: { 's3:prefix': `${MEDIA_PREFIX.public}*` },
    });
    allow(this.deletePublicMedia, ['s3:DeleteObject'], [media(MEDIA_PREFIX.public)]);

    this.activityLog = rustFunction('ActivityLog', 'activity-log', {
      environment: { ACTIVITY_TABLE: activityTable.tableName },
      deadLetterQueue: eventDeadLetters,
    });
    allow(this.activityLog, ['dynamodb:PutItem'], [activityTable.tableArn]);
  }
}
