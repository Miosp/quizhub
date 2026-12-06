export const SERVICES_STACK_PREFIX = 'Services-';

/** Logical IDs, which are also the prefixes of the generated state machine names. */
export const GAME_LOOP_ID = 'GameLoop';
export const PUBLISH_TEMPLATE_ID = 'PublishTemplate';

/** Construct IDs, which are also the prefixes of the generated task and execution role names. */
export const ONE_OFF_TASK_IDS = ['Migrate', 'Loadgen'] as const;
export type OneOffTaskId = (typeof ONE_OFF_TASK_IDS)[number];

export const taskFamily = (environment: string, id: OneOffTaskId) => `quizhub-${environment}-${id.toLowerCase()}`;

export const SERVICE_NAMES = ['web', 'game', 'library', 'hosts'] as const;
export type ServiceName = (typeof SERVICE_NAMES)[number];

/** Services that players use during a game; only these run in two zones and scale up for games. */
export const PLAY_SERVICE_NAMES = ['web', 'game'] as const satisfies readonly ServiceName[];

export const isPlayService = (name: ServiceName) => (PLAY_SERVICE_NAMES as readonly ServiceName[]).includes(name);

export const LAMBDA_NAMES = [
  'score-round',
  'stats',
  'image-resize',
  'text-check',
  'image-check',
  'copy-media',
  'delete-public-media',
  'activity-log',
] as const;
export type LambdaName = (typeof LAMBDA_NAMES)[number];
