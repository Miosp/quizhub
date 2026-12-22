import { Duration, RemovalPolicy } from 'aws-cdk-lib';
import * as appscaling from 'aws-cdk-lib/aws-applicationautoscaling';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';
import { EnvironmentSettings } from './environments';
import { ServiceName, isPlayService } from './names';
import { RuntimeConfig } from './runtime-config';

const TASK_CPU = 512;
const TASK_MEMORY_MIB = 1024;
const APP_CPU = 192;
const APP_MEMORY_MIB = 640;
const AGENT_IMAGE = 'public.ecr.aws/aws-appconfig/aws-appconfig-agent:2.0.266541';
const AGENT_MEMORY_MIB = 64;
const STOP_TIMEOUT = Duration.seconds(45);
const HEALTH_CHECK = {
  interval: Duration.seconds(10),
  timeout: Duration.seconds(5),
  retries: 3,
  startPeriod: Duration.seconds(10),
};
/** Limit of the proxy in front of every service that others call. */
export const REQUEST_TIMEOUT = Duration.seconds(2);
const HIGH_RESOLUTION_SECONDS = 20;
const HIGH_RESOLUTION_CPU = 'ECSServiceAverageCPUUtilizationHighResolution';
const PREDEFINED_METRIC_PROPERTY =
  'TargetTrackingScalingPolicyConfiguration.PredefinedMetricSpecification.PredefinedMetricType';
export const SCALE_OUT_COOLDOWN = Duration.seconds(60);
export const SCALE_IN_COOLDOWN = Duration.seconds(300);

export const RUNTIME_PLATFORM: ecs.RuntimePlatform = {
  cpuArchitecture: ecs.CpuArchitecture.ARM64,
  operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
};

export const repositoryImage = (scope: Construct, name: string, imageTag: string) =>
  ecs.ContainerImage.fromEcrRepository(
    ecr.Repository.fromRepositoryName(scope, `${name}Repository`, `quizhub/${name}`),
    imageTag,
  );

export const containerLogs = (scope: Construct, id: string, streamPrefix: string) =>
  ecs.LogDrivers.awsLogs({
    streamPrefix,
    logGroup: new logs.LogGroup(scope, id, {
      retention: logs.RetentionDays.ONE_WEEK,
      removalPolicy: RemovalPolicy.DESTROY,
    }),
    mode: ecs.AwsLogDriverMode.NON_BLOCKING,
  });

export interface FargateServiceProps {
  readonly settings: EnvironmentSettings;
  readonly cluster: ecs.ICluster;
  readonly vpc: ec2.IVpc;
  readonly name: ServiceName;
  readonly imageTag: string;
  readonly port: number;
  readonly environment: Record<string, string>;
  /** Reachable for other services as `http://<name>:<port>`. */
  readonly discoverable: boolean;
  /** Adds the AppConfig agent sidecar. */
  readonly runtimeConfig?: RuntimeConfig;
  readonly readonlyRootFilesystem?: boolean;
  readonly healthCheckGracePeriod?: Duration;
  /** Container health check, for services without load balancer. */
  readonly healthCheckCommand?: string;
}

/** One application service with its own task role, security group and log group. */
export class FargateService extends Construct {
  readonly service: ecs.FargateService;
  readonly taskRole: ecs.FargateTaskDefinition['taskRole'];
  readonly scaling: ecs.ScalableTaskCount;

  constructor(scope: Construct, id: string, props: FargateServiceProps) {
    super(scope, id);
    const { settings, cluster, name, port } = props;
    const minTasks = isPlayService(name) ? settings.playMinTasks : settings.minTasks;

    const taskDefinition = new ecs.FargateTaskDefinition(this, 'Task', {
      family: `quizhub-${settings.name}-${name}`,
      cpu: TASK_CPU,
      memoryLimitMiB: TASK_MEMORY_MIB,
      runtimePlatform: RUNTIME_PLATFORM,
    });
    this.taskRole = taskDefinition.taskRole;

    const logging = containerLogs(this, 'Logs', name);
    const app = taskDefinition.addContainer('app', {
      image: repositoryImage(this, name, props.imageTag),
      cpu: APP_CPU,
      memoryLimitMiB: APP_MEMORY_MIB,
      environment: { PORT: String(port), ...props.environment },
      readonlyRootFilesystem: props.readonlyRootFilesystem ?? false,
      stopTimeout: STOP_TIMEOUT,
      healthCheck: props.healthCheckCommand
        ? { command: ['CMD-SHELL', props.healthCheckCommand], ...HEALTH_CHECK }
        : undefined,
      logging,
    });
    app.addPortMappings({ name, containerPort: port, appProtocol: ecs.AppProtocol.http });

    if (props.runtimeConfig) {
      taskDefinition.addContainer('appconfig-agent', {
        image: ecs.ContainerImage.fromRegistry(AGENT_IMAGE),
        memoryReservationMiB: AGENT_MEMORY_MIB,
        // The services fall back to built-in defaults without it.
        essential: false,
        enableRestartPolicy: true,
        logging,
      });
      props.runtimeConfig.grantRead(taskDefinition.taskRole);
    }

    const securityGroup = new ec2.SecurityGroup(this, 'SecurityGroup', {
      vpc: props.vpc,
      description: `${name} tasks`,
    });

    this.service = new ecs.FargateService(this, 'Service', {
      serviceName: name,
      cluster,
      taskDefinition,
      desiredCount: minTasks,
      capacityProviderStrategies: [{ capacityProvider: settings.spot ? 'FARGATE_SPOT' : 'FARGATE', weight: 1 }],
      assignPublicIp: true,
      vpcSubnets: { subnets: props.vpc.publicSubnets },
      securityGroups: [securityGroup],
      minHealthyPercent: 100,
      maxHealthyPercent: 200,
      circuitBreaker: { rollback: true },
      availabilityZoneRebalancing: ecs.AvailabilityZoneRebalancing.ENABLED,
      healthCheckGracePeriod: props.healthCheckGracePeriod,
      serviceConnectConfiguration: {
        services: props.discoverable
          ? [
              {
                portMappingName: name,
                // Also the metric dimension, so it has to differ between environments.
                discoveryName: discoveryName(settings, name),
                dnsName: name,
                port,
                perRequestTimeout: REQUEST_TIMEOUT,
              },
            ]
          : [],
      },
    });

    if (settings.highResolutionMetrics) {
      (this.service.node.defaultChild as ecs.CfnService).monitoring = {
        metricConfigurations: [{ metricNames: ['CPUUtilization'], resolutionSeconds: HIGH_RESOLUTION_SECONDS }],
      };
    }

    this.scaling = this.service.autoScaleTaskCount({ minCapacity: minTasks, maxCapacity: settings.maxTasks });
  }

  /** Keeps the average CPU utilization at `targetPercent`. */
  scaleOnCpu(settings: EnvironmentSettings, targetPercent: number) {
    this.scaling.scaleOnCpuUtilization('Cpu', {
      targetUtilizationPercent: targetPercent,
      scaleOutCooldown: SCALE_OUT_COOLDOWN,
      scaleInCooldown: SCALE_IN_COOLDOWN,
    });
    if (!settings.highResolutionMetrics) return;
    // The L2 does not offer this metric yet.
    for (const child of this.scaling.node.findAll()) {
      if (!(child instanceof appscaling.CfnScalingPolicy)) continue;
      child.addPropertyOverride(PREDEFINED_METRIC_PROPERTY, HIGH_RESOLUTION_CPU);
    }
  }
}

export const discoveryName = (settings: EnvironmentSettings, name: ServiceName) => `${name}-${settings.name}`;
