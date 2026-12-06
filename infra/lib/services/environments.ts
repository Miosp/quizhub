export const ENVIRONMENT_NAMES = ['dev', 'demo', 'integ'] as const;
export type EnvironmentName = (typeof ENVIRONMENT_NAMES)[number];

export interface EnvironmentSettings {
  readonly name: EnvironmentName;
  /** Minimum of the services that players do not use. */
  readonly minTasks: number;
  /** Minimum of the services that players use, outside games. */
  readonly playMinTasks: number;
  readonly maxTasks: number;
  /** Minimum of the services that players use during a game, set by the game workflow. */
  readonly gameMinTasks: number;
  readonly spot: boolean;
  /** CloudFront and DNS records, which only one environment at a time can have. */
  readonly edge: boolean;
  /** 20-second CPU metrics, which are charged like custom metrics. */
  readonly highResolutionMetrics: boolean;
  /** Configuration changes roll out gradually instead of at once. */
  readonly gradualRollout: boolean;
}

export const ENVIRONMENTS: Record<EnvironmentName, EnvironmentSettings> = {
  dev: {
    name: 'dev',
    minTasks: 1,
    playMinTasks: 2,
    maxTasks: 3,
    gameMinTasks: 2,
    spot: true,
    edge: true,
    highResolutionMetrics: false,
    gradualRollout: false,
  },
  demo: {
    name: 'demo',
    minTasks: 3,
    playMinTasks: 3,
    maxTasks: 12,
    gameMinTasks: 6,
    spot: false,
    edge: true,
    highResolutionMetrics: true,
    gradualRollout: true,
  },
  /** Reduced stack of the integration tests. */
  integ: {
    name: 'integ',
    minTasks: 1,
    playMinTasks: 1,
    maxTasks: 2,
    gameMinTasks: 1,
    spot: true,
    edge: false,
    highResolutionMetrics: false,
    gradualRollout: false,
  },
};

export const isEnvironmentName = (name: unknown): name is EnvironmentName =>
  ENVIRONMENT_NAMES.includes(name as EnvironmentName);
