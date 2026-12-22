import { Duration } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import { Construct } from 'constructs';
import { AURORA_CLUSTER_ID, TABLE } from '../data-names';
import { EnvironmentSettings } from './environments';
import { discoveryName } from './fargate-service';
import { SERVICE_NAMES, ServiceName } from './names';

const PERIOD = Duration.minutes(1);
const ERROR_RATE_PERCENT = 2;
const P95_SECONDS = 1;
const GAME_ERRORS_PER_MINUTE = 5;
const EVALUATION_PERIODS = 3;
const ROLLBACK_EVALUATION_PERIODS = 2;
const GRAPH_SIZE = { width: 8, height: 6 };

const sum = { statistic: cloudwatch.Stats.SUM, period: PERIOD };

const metric = (
  namespace: string,
  metricName: string,
  dimensionsMap: Record<string, string>,
  options: cloudwatch.MetricOptions = sum,
) => new cloudwatch.Metric({ namespace, metricName, dimensionsMap, period: PERIOD, ...options });

export interface ServiceAlarmsProps {
  readonly settings: EnvironmentSettings;
  readonly alb: elbv2.ApplicationLoadBalancer;
}

/** Alarms that also roll back configuration changes. */
export class RollbackAlarms extends Construct {
  readonly gameErrors: cloudwatch.Alarm;
  readonly latency: cloudwatch.Alarm;

  constructor(scope: Construct, id: string, props: ServiceAlarmsProps) {
    super(scope, id);
    const alarmOptions = {
      evaluationPeriods: ROLLBACK_EVALUATION_PERIODS,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    };
    this.gameErrors = new cloudwatch.Alarm(this, 'GameErrors', {
      alarmDescription: 'The game service answers with HTTP 5xx',
      metric: serviceErrors(props.settings, 'game'),
      threshold: GAME_ERRORS_PER_MINUTE,
      ...alarmOptions,
    });
    this.latency = new cloudwatch.Alarm(this, 'Latency', {
      alarmDescription: '95th percentile of the response time',
      metric: props.alb.metrics.targetResponseTime({ statistic: cloudwatch.Stats.p(95), period: PERIOD }),
      threshold: P95_SECONDS,
      ...alarmOptions,
    });
  }
}

const serviceErrors = (settings: EnvironmentSettings, name: ServiceName) =>
  metric('AWS/ECS', 'HTTPCode_Target_5XX_Count', { TargetDiscoveryName: discoveryName(settings, name) }, {
    ...sum,
    label: name,
  });

export interface ObservabilityProps extends ServiceAlarmsProps {
  readonly availabilityZones: readonly string[];
  readonly webTargets: elbv2.ApplicationTargetGroup;
  readonly services: Record<ServiceName, ecs.FargateService>;
  readonly deadLetterQueues: readonly sqs.IQueue[];
  readonly stateMachines: Record<string, sfn.StateMachine>;
  readonly rollbackAlarms: RollbackAlarms;
}

export class Observability extends Construct {
  constructor(scope: Construct, id: string, props: ObservabilityProps) {
    super(scope, id);
    const { alb, settings } = props;

    const alarm = (constructId: string, alarmDescription: string, alarmMetric: cloudwatch.IMetric, options: Partial<cloudwatch.AlarmProps> = {}) =>
      new cloudwatch.Alarm(this, constructId, {
        alarmDescription,
        metric: alarmMetric,
        threshold: 0,
        evaluationPeriods: 1,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        ...options,
      });

    const errorRate = new cloudwatch.MathExpression({
      expression: '100 * (target + balancer) / requests',
      usingMetrics: {
        target: alb.metrics.httpCodeTarget(elbv2.HttpCodeTarget.TARGET_5XX_COUNT, sum),
        balancer: alb.metrics.httpCodeElb(elbv2.HttpCodeElb.ELB_5XX_COUNT, sum),
        requests: alb.metrics.requestCount(sum),
      },
      label: '5xx %',
      period: PERIOD,
    });
    const deadLetters = props.deadLetterQueues.map((queue) =>
      queue.metricApproximateNumberOfMessagesVisible({ statistic: cloudwatch.Stats.MAXIMUM, period: PERIOD }),
    );
    const failedExecutions = Object.entries(props.stateMachines).flatMap(([name, machine]) => [
      machine.metricFailed({ ...sum, label: `${name} failed` }),
      machine.metricTimedOut({ ...sum, label: `${name} timed out` }),
    ]);
    const total = (label: string, metrics: cloudwatch.IMetric[]) =>
      new cloudwatch.MathExpression({
        expression: `SUM([${metrics.map((_, index) => `FILL(m${index}, 0)`).join(', ')}])`,
        usingMetrics: Object.fromEntries(metrics.map((value, index) => [`m${index}`, value])),
        label,
        period: PERIOD,
      });

    const alarms = [
      props.rollbackAlarms.gameErrors,
      props.rollbackAlarms.latency,
      alarm('ErrorRate', 'Share of requests answered with HTTP 5xx', errorRate, {
        threshold: ERROR_RATE_PERCENT,
        evaluationPeriods: EVALUATION_PERIODS,
      }),
      alarm('DeadLetters', 'Messages that could not be processed', total('dead letters', deadLetters)),
      alarm('FailedExecutions', 'Failed workflow executions', total('failed executions', failedExecutions)),
      alarm('FailedRestoreTests', 'Failed restore jobs', metric('AWS/Backup', 'NumberOfRestoreJobsFailed', {})),
    ];

    const zoneMetric = (name: string, options?: cloudwatch.MetricOptions, dimensions: Record<string, string> = {}) =>
      props.availabilityZones.map((zone) =>
        metric('AWS/ApplicationELB', name, { ...dimensions, LoadBalancer: alb.loadBalancerFullName, AvailabilityZone: zone }, {
          ...(options ?? sum),
          label: zone,
        }),
      );
    const healthyTargets = zoneMetric(
      'HealthyHostCount',
      { statistic: cloudwatch.Stats.MINIMUM },
      { TargetGroup: props.webTargets.targetGroupFullName },
    );
    const perService = (create: (name: ServiceName) => cloudwatch.IMetric) => SERVICE_NAMES.map(create);
    const aurora = (name: string) =>
      metric('AWS/RDS', name, { DBClusterIdentifier: AURORA_CLUSTER_ID }, { statistic: cloudwatch.Stats.AVERAGE });
    const gameTable = (name: string) => metric('AWS/DynamoDB', name, { TableName: TABLE.game });
    const graph = (title: string, left: cloudwatch.IMetric[], right?: cloudwatch.IMetric[]) =>
      new cloudwatch.GraphWidget({ title, left, right, ...GRAPH_SIZE });

    new cloudwatch.Dashboard(this, 'Dashboard', {
      defaultInterval: Duration.hours(1),
      widgets: [
        [
          new cloudwatch.AlarmStatusWidget({ title: 'Alarms', alarms, width: 16, height: GRAPH_SIZE.height }),
          graph('HTTP 5xx', [errorRate], perService((name) => serviceErrors(settings, name))),
        ],
        [
          graph('Requests per zone', zoneMetric('RequestCount')),
          graph('Response time p95 per zone (s)', zoneMetric('TargetResponseTime', { statistic: cloudwatch.Stats.p(95) })),
          // Stacked, because equal lines would cover each other.
          new cloudwatch.GraphWidget({
            title: 'Healthy web targets per zone',
            left: healthyTargets,
            stacked: true,
            ...GRAPH_SIZE,
          }),
        ],
        [
          graph(
            'Running tasks',
            perService((name) =>
              props.services[name].metric('LiveTaskCount', {
                statistic: cloudwatch.Stats.MAXIMUM,
                period: PERIOD,
                label: name,
              }),
            ),
          ),
          graph(
            'CPU (%)',
            perService((name) => props.services[name].metricCpuUtilization({ period: PERIOD, label: name })),
          ),
          graph('Memory (%)', perService((name) => props.services[name].metricMemoryUtilization({ period: PERIOD, label: name }))),
        ],
        [
          graph('Aurora', [aurora('ServerlessDatabaseCapacity')], [aurora('DatabaseConnections')]),
          graph('Game table', [
            gameTable('ConditionalCheckFailedRequests'),
            gameTable('TransactionConflict'),
            gameTable('ReadThrottleEvents'),
            gameTable('WriteThrottleEvents'),
          ]),
          graph('Workflows and dead letters', failedExecutions, deadLetters),
        ],
      ],
    });
  }
}
