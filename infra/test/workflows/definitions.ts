import { gameLoopDefinition } from '../../lib/services/workflows/game-loop';
import { publishTemplateDefinition } from '../../lib/services/workflows/publish-template';

const lambdaArn = (name: string) => `arn:aws:lambda:eu-central-1:123456789012:function:${name}`;

export const SERVICES = ['web', 'game', 'library', 'hosts'];
export const MIN_TASKS = 3;
export const GAME_MIN_TASKS = 6;
export const WEB_TARGET_GROUP_ARN = 'arn:aws:elasticloadbalancing:eu-central-1:123456789012:targetgroup/web/1';

export const GAME_LOOP = gameLoopDefinition({
  gameTableName: 'game',
  eventBusName: 'bus',
  scoreRoundArn: lambdaArn('score-round'),
  clusterName: 'cluster',
  serviceNames: SERVICES,
  minTasks: MIN_TASKS,
  gameMinTasks: GAME_MIN_TASKS,
  webTargetGroupArn: WEB_TARGET_GROUP_ARN,
});

export const PUBLISH_TEMPLATE = publishTemplateDefinition({
  eventBusName: 'bus',
  libraryQueueUrl: 'https://sqs.eu-central-1.amazonaws.com/123456789012/library-commands',
  textCheckArn: lambdaArn('text-check'),
  imageCheckArn: lambdaArn('image-check'),
  copyMediaArn: lambdaArn('copy-media'),
  deletePublicMediaArn: lambdaArn('delete-public-media'),
});
