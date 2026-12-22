import * as path from 'node:path';
import { App, Duration, Stack } from 'aws-cdk-lib';
import { ApplicationLogLevel } from 'aws-cdk-lib/aws-lambda';
import * as s3assets from 'aws-cdk-lib/aws-s3-assets';
import { AwsApiCall, ExpectedResult, IApiCall, IntegTest, Match } from '@aws-cdk/integ-tests-alpha';
import { context as featureFlags } from '../../cdk.json';
import { CONFIG } from '../../lib/config';
import { MEDIA_PREFIX } from '../../lib/data-names';
import { addServicesStack } from '../../lib/session-stacks';

/**
 * Deploys the reduced stack `Services-integ` next to the permanent stacks. Needs the images and Lambda
 * binaries of the commit in IMAGE_TAG.
 */
const imageTag = process.env.IMAGE_TAG;
const TIMEOUT = Duration.minutes(5);
const INTERVAL = Duration.seconds(15);

const app = new App({ context: { ...featureFlags, env: 'integ', imageTag } });
const stack = addServicesStack(app, CONFIG)!;
const env = { account: CONFIG.account, region: CONFIG.region };
const assertionStack = new Stack(app, 'Services-integ-assertions', { env });

const test = new IntegTest(app, 'Services', {
  testCases: [stack],
  assertionStack,
  regions: [CONFIG.region],
  cdkCommandOptions: { destroy: { args: { force: true } } },
  providerLogLevel: ApplicationLogLevel.INFO,
});

/** A call that waits is repeated by a second function with its own role, which exists only after `until`. */
const allow = (call: IApiCall, actions: string[], resources: string[]) => {
  const statement = { Effect: 'Allow', Action: actions, Resource: resources };
  call.provider.addToRolePolicy(statement);
  (call as AwsApiCall).waiterProvider?.addToRolePolicy(statement);
};

const until = (call: IApiCall, expected: ExpectedResult) =>
  call.expect(expected).waitForAssertions({ totalTimeout: TIMEOUT, interval: INTERVAL });

const targetHealth = test.assertions.awsApiCall('elastic-load-balancing-v2', 'describeTargetHealth', {
  TargetGroupArn: stack.targetGroupArn,
});
until(
  targetHealth,
  ExpectedResult.objectLike({ TargetHealthDescriptions: [Match.objectLike({ TargetHealth: { State: 'healthy' } })] }),
);
allow(targetHealth, ['elasticloadbalancing:DescribeTargetHealth'], ['*']);

// There is no such game, so the execution ends right after it failed to claim the game.
const gameStarted = test.assertions.awsApiCall('EventBridge', 'putEvents', {
  Entries: [
    {
      EventBusName: stack.messaging.bus.eventBusName,
      Source: 'quizhub.game',
      DetailType: 'GameStarted',
      Detail: JSON.stringify({ gameId: 'integ-test', questionCount: 1, answerWindowMs: 1000, revealMs: 1000 }),
    },
  ],
});
allow(gameStarted, ['events:PutEvents'], [stack.messaging.bus.eventBusArn]);

const executions = test.assertions.awsApiCall('SFN', 'listExecutions', {
  stateMachineArn: stack.workflows.gameLoop.stateMachineArn,
  statusFilter: 'SUCCEEDED',
});
until(executions, ExpectedResult.objectLike({ executions: [Match.objectLike({ status: 'SUCCEEDED' })] }));
allow(executions, ['states:ListExecutions'], [stack.workflows.gameLoop.stateMachineArn]);

const image = new s3assets.Asset(assertionStack, 'Image', { path: path.join(__dirname, 'fixtures/gradient.png') });
const bucket = stack.permanent.mediaBucket;
const imageName = `integ/${imageTag}-${Date.now()}`;
const upload = test.assertions.awsApiCall('S3', 'copyObject', {
  Bucket: bucket.bucketName,
  Key: `${MEDIA_PREFIX.uploads}${imageName}.png`,
  CopySource: `${image.s3BucketName}/${image.s3ObjectKey}`,
});
allow(upload, ['s3:GetObject', 's3:GetObjectTagging'], [image.bucket.arnForObjects(image.s3ObjectKey)]);
allow(upload, ['s3:PutObject', 's3:PutObjectTagging'], [bucket.arnForObjects(`${MEDIA_PREFIX.uploads}integ/*`)]);

const resized = test.assertions.awsApiCall('S3', 'listObjectsV2', {
  Bucket: bucket.bucketName,
  Prefix: `${MEDIA_PREFIX.resized}${imageName}`,
});
until(resized, ExpectedResult.objectLike({ KeyCount: 1 }));
allow(resized, ['s3:ListBucket'], [bucket.bucketArn]);

targetHealth.next(gameStarted).next(executions).next(upload).next(resized);
