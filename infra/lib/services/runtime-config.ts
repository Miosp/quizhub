import { CfnDeletionPolicy, Duration, Stack } from 'aws-cdk-lib';
import * as appconfig from 'aws-cdk-lib/aws-appconfig';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import { EnvironmentSettings } from './environments';

const AGENT_PORT = 2772;
const EVENTBRIDGE_EXTENSION = 'AWS.AppConfig.DeploymentNotificationsToEventBridge';
const ALL_AT_ONCE = appconfig.RolloutStrategy.linear({ growthFactor: 100, deploymentDuration: Duration.minutes(0) });
const GRADUAL = appconfig.RolloutStrategy.linear({
  growthFactor: 20,
  deploymentDuration: Duration.minutes(5),
  finalBakeTime: Duration.minutes(5),
});

const FLAGS: Record<string, boolean> = {
  double_points: false,
  maintenance_banner: false,
  marketplace_enabled: true,
  answer_check_v2: false,
};

const mapFlags = <T>(value: (name: string, enabled: boolean) => T) =>
  Object.fromEntries(Object.entries(FLAGS).map(([name, enabled]) => [name, value(name, enabled)]));

const FEATURE_FLAGS = {
  version: '1',
  flags: mapFlags((name) => ({ name })),
  values: mapFlags((_, enabled) => ({ enabled })),
};

const integer = (minimum: number, maximum: number) => ({ type: 'integer', minimum, maximum });
/** web/src/lib/server/services/client.ts */
const WEB_READ_TIMEOUT_MS = 4000;
const WEB_WRITE_TIMEOUT_MS = 10_000;

const objectSchema = (properties: Record<string, object>) => ({
  type: 'object',
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});

/** The version AppConfig validators support. */
const SCHEMA_DIALECT = 'http://json-schema.org/draft-04/schema#';
const PLAN_LIMITS = objectSchema({
  max_players: integer(1, 2000),
  max_quizzes: integer(1, 10000),
  publish_per_month: integer(0, 1000),
});

/** Freeform profiles: initial content and the schema every later version must match. */
export const FREEFORM_PROFILES = {
  plans: {
    content: {
      free: { max_players: 50, max_quizzes: 20, publish_per_month: 3 },
      pro: { max_players: 500, max_quizzes: 200, publish_per_month: 30 },
    },
    schema: {
      $schema: SCHEMA_DIALECT,
      ...objectSchema({ free: PLAN_LIMITS, pro: PLAN_LIMITS }),
      additionalProperties: PLAN_LIMITS,
    },
  },
  'game-settings': {
    content: { answer_window_seconds: 10, reveal_seconds: 5, poll_interval_ms: 1000, publish_failure_rate: 0 },
    schema: {
      $schema: SCHEMA_DIALECT,
      ...objectSchema({
        answer_window_seconds: integer(3, 120),
        reveal_seconds: integer(1, 60),
        poll_interval_ms: integer(250, 10000),
        publish_failure_rate: { type: 'number', minimum: 0, maximum: 1 },
      }),
    },
  },
  resilience: {
    content: { upstream_timeout_ms: 2000, upstream_retries: 2, join_retry_budget_ms: 1500 },
    schema: {
      $schema: SCHEMA_DIALECT,
      ...objectSchema({
        // Below the timeouts of web, 4 s for reads and 10 s for writes, so that web gets the service's answer.
        upstream_timeout_ms: integer(100, WEB_READ_TIMEOUT_MS - 1000),
        upstream_retries: integer(0, 5),
        join_retry_budget_ms: integer(100, WEB_WRITE_TIMEOUT_MS / 2),
      }),
    },
  },
} as const;

export interface RuntimeConfigProps {
  readonly settings: EnvironmentSettings;
  /** An alarm during a rollout rolls the configuration back. */
  readonly rollbackAlarms: cloudwatch.IAlarm[];
}

export class RuntimeConfig extends Construct {
  readonly application: appconfig.Application;
  readonly environment: appconfig.Environment;
  /** For deployments made while the environment is running. */
  readonly rolloutStrategy: appconfig.DeploymentStrategy;

  constructor(scope: Construct, id: string, props: RuntimeConfigProps) {
    super(scope, id);
    const deletionProtectionCheck = appconfig.DeletionProtectionCheck.BYPASS;

    this.application = new appconfig.Application(this, 'Application', {
      applicationName: `quizhub-${props.settings.name}`,
    });
    this.environment = new appconfig.Environment(this, 'Environment', {
      application: this.application,
      environmentName: props.settings.name,
      monitors: props.rollbackAlarms.map((alarm) => appconfig.Monitor.fromCloudWatchAlarm(alarm)),
      deletionProtectionCheck,
    });

    // The first version of each profile goes out at once; nothing is running yet.
    const initialStrategy = new appconfig.DeploymentStrategy(this, 'InitialStrategy', { rolloutStrategy: ALL_AT_ONCE });
    this.rolloutStrategy = new appconfig.DeploymentStrategy(this, 'RolloutStrategy', {
      rolloutStrategy: props.settings.gradualRollout ? GRADUAL : ALL_AT_ONCE,
    });

    const profile = (
      name: string,
      content: object,
      options: Pick<appconfig.HostedConfigurationProps, 'type' | 'validators'>,
    ) => {
      const configuration = new appconfig.HostedConfiguration(this, `Profile-${name}`, {
        application: this.application,
        name,
        content: appconfig.ConfigurationContent.fromInlineJson(JSON.stringify(content)),
        deployTo: [this.environment],
        deploymentStrategy: initialStrategy,
        deletionProtectionCheck,
        ...options,
      });
      // The L2 keeps versions forever. Replaced ones stay available for rollbacks while the stack lives.
      for (const child of configuration.node.findAll()) {
        if (!(child instanceof appconfig.CfnHostedConfigurationVersion)) continue;
        child.cfnOptions.deletionPolicy = CfnDeletionPolicy.DELETE;
      }
    };

    profile('features', FEATURE_FLAGS, { type: appconfig.ConfigurationType.FEATURE_FLAGS });
    for (const [name, { content, schema }] of Object.entries(FREEFORM_PROFILES)) {
      profile(name, content, {
        type: appconfig.ConfigurationType.FREEFORM,
        validators: [appconfig.JsonSchemaValidator.fromInline(JSON.stringify(schema))],
      });
    }

    new appconfig.CfnExtensionAssociation(this, 'EventBridgeNotifications', {
      extensionIdentifier: EVENTBRIDGE_EXTENSION,
      resourceIdentifier: this.environment.environmentArn,
    });
  }

  /** Base URL of the agent sidecar. */
  get agentUrl() {
    return `http://localhost:${AGENT_PORT}/applications/${this.application.applicationId}/environments/${this.environment.environmentId}/configurations`;
  }

  grantRead(role: iam.IRole) {
    role.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ['appconfig:StartConfigurationSession', 'appconfig:GetLatestConfiguration'],
        resources: [
          Stack.of(this).formatArn({
            service: 'appconfig',
            resource: 'application',
            resourceName: `${this.application.applicationId}/environment/${this.environment.environmentId}/configuration/*`,
          }),
        ],
      }),
    );
  }
}
