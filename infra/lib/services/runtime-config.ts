import { CfnDeletionPolicy, Duration, Stack } from 'aws-cdk-lib';
import * as appconfig from 'aws-cdk-lib/aws-appconfig';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import { EnvironmentSettings } from './environments';
import { REQUEST_TIMEOUT } from './fargate-service';

const AGENT_PORT = 2772;
const EVENTBRIDGE_EXTENSION = 'AWS.AppConfig.DeploymentNotificationsToEventBridge';
const INSTANT = appconfig.RolloutStrategy.linear({
  growthFactor: 100,
  deploymentDuration: Duration.minutes(0),
  finalBakeTime: Duration.minutes(0),
});
const GRADUAL = appconfig.RolloutStrategy.linear({
  growthFactor: 20,
  deploymentDuration: Duration.minutes(5),
  finalBakeTime: Duration.minutes(5),
});

const FLAGS: Record<string, boolean> = {
  double_points: false,
  maintenance_banner: false,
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
/** Left for a service to answer by itself after it has given up on a call or a write. */
const ANSWER_MARGIN_MS = 200;
/** The proxy between the services ends every request after its own timeout, so longer waits have no effect. */
const MAX_WAIT_MS = REQUEST_TIMEOUT.toMilliseconds() - ANSWER_MARGIN_MS;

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
    content: { upstream_timeout_ms: 1800, upstream_retries: 2, join_retry_budget_ms: 1500 },
    schema: {
      $schema: SCHEMA_DIALECT,
      ...objectSchema({
        upstream_timeout_ms: integer(100, MAX_WAIT_MS),
        upstream_retries: integer(0, 5),
        join_retry_budget_ms: integer(100, MAX_WAIT_MS),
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
  /** For changes that the rollback alarms should watch. */
  readonly gradualStrategy: appconfig.DeploymentStrategy;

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

    // The admin pages tell the strategies apart by their names.
    const instantStrategy = new appconfig.DeploymentStrategy(this, 'InstantStrategy', {
      deploymentStrategyName: `quizhub-${props.settings.name}-instant`,
      rolloutStrategy: INSTANT,
    });
    this.gradualStrategy = new appconfig.DeploymentStrategy(this, 'GradualStrategy', {
      deploymentStrategyName: `quizhub-${props.settings.name}-gradual`,
      rolloutStrategy: GRADUAL,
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
        // Nothing is running yet when the first version goes out.
        deploymentStrategy: instantStrategy,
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
