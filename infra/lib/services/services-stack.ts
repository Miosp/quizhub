import { Annotations, ArnFormat, CfnOutput, Duration, Lazy, Stack, StackProps, Tags } from 'aws-cdk-lib';
import * as cloudmap from 'aws-cdk-lib/aws-servicediscovery';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import { Construct } from 'constructs';
import { PROJECT_TAG, ProjectConfig } from '../config';
import { AURORA_CLUSTER_ID, BACKUP_VAULT_NAME } from '../data-names';
import { blockDeployment } from '../deploy-blocker';
import { DEFAULT_LAMBDA_ARTIFACTS } from '../rust-function';
import { Edge } from './edge';
import { EnvironmentSettings } from './environments';
import { EventRules } from './event-rules';
import { FargateService, FargateServiceProps, SCALE_IN_COOLDOWN, SCALE_OUT_COOLDOWN } from './fargate-service';
import { Functions } from './functions';
import { LoadBalancer } from './load-balancer';
import { Messaging } from './messaging';
import { ONE_OFF_TASK_IDS, ServiceName } from './names';
import { Observability, RollbackAlarms } from './observability';
import { OneOffTasks } from './one-off-tasks';
import { DATABASE_PORT, PermanentResources } from './permanent-resources';
import { RuntimeConfig } from './runtime-config';
import { Workflows } from './workflows/workflows';

const SERVICE_PORT = 8080;
const WEB_PORT = 3000;
const CPU_TARGET_PERCENT = 50;
/** To be replaced by the measured capacity of one task. */
const WEB_REQUESTS_PER_TARGET = 1000;
const WEB_HEALTH_CHECK_GRACE = Duration.seconds(60);
/** Path in the service images. */
const DATABASE_CA_FILE = '/etc/ssl/rds-ca.pem';
const MISSING_IMAGE_TAG = 'missing';

export interface ServicesStackProps extends StackProps {
  readonly config: ProjectConfig;
  readonly settings: EnvironmentSettings;
  readonly hostedZoneId: string;
  readonly originCertificateArn: string;
  readonly playCertificateArn: string;
  /** Git commit the images were built from. Without it the stack can be synthesized but not deployed. */
  readonly imageTag?: string;
  readonly lambdaArtifactsDir?: string;
}

/** Per session: everything that runs. Nothing in it outlives the stack. */
export class ServicesStack extends Stack {
  readonly workflows: Workflows;
  readonly messaging: Messaging;
  readonly permanent: PermanentResources;
  readonly targetGroupArn: string;
  private readonly zones: string[];

  constructor(scope: Construct, id: string, props: ServicesStackProps) {
    super(scope, id, { ...props, tags: { project: PROJECT_TAG, lifetime: 'session' } });
    Tags.of(this).add('lifetime', 'session');
    const { config, settings } = props;
    this.zones = [...config.availabilityZones];
    const playUrl = `https://play.${config.zoneName}`;
    const originUrl = `https://origin.${config.zoneName}`;
    const authUrl = `https://auth.${config.zoneName}`;
    if (!props.imageTag) blockDeployment(this, 'MissingImageTag', 'Pass the image tag as -c imageTag=<git commit>.');
    const imageTag = props.imageTag ?? MISSING_IMAGE_TAG;

    // The task security groups allow all outbound traffic, so only the ingress side of a rule matters.
    Annotations.of(this).acknowledgeWarning('@aws-cdk/aws-ec2:ipv4IgnoreEgressRule');

    this.permanent = new PermanentResources(this, 'Permanent', config);
    const { vpc, gameTable, sessionsTable, activityTable } = this.permanent;

    const cluster = new ecs.Cluster(this, 'Cluster', {
      vpc,
      containerInsightsV2: ecs.ContainerInsights.DISABLED,
      defaultCloudMapNamespace: {
        name: `quizhub-${settings.name}`,
        type: cloudmap.NamespaceType.HTTP,
        useForServiceConnect: true,
      },
    });
    // Not a separate association resource, which cannot be deleted while services still use it.
    (cluster.node.defaultChild as ecs.CfnCluster).capacityProviders = ['FARGATE', 'FARGATE_SPOT'];

    this.messaging = new Messaging(this, 'Messaging');
    const functions = new Functions(this, 'Functions', {
      permanent: this.permanent,
      messaging: this.messaging,
      artifactsDir: props.lambdaArtifactsDir ?? DEFAULT_LAMBDA_ARTIFACTS,
    });
    this.workflows = new Workflows(this, 'Workflows', {
      settings,
      permanent: this.permanent,
      cluster,
      messaging: this.messaging,
      functions,
      // The target group comes with the web service, which needs the state machines first.
      webTargetGroupArn: Lazy.string({ produce: () => this.targetGroupArn }),
    });
    new EventRules(this, 'EventRules', {
      messaging: this.messaging,
      functions,
      clusterArn: cluster.clusterArn,
      mediaBucketName: this.permanent.mediaBucket.bucketName,
    });

    const loadBalancer = new LoadBalancer(this, 'LoadBalancer', {
      vpc,
      certificateArn: props.originCertificateArn,
      cloudfrontPrefixListId: config.cloudfrontPrefixListId,
    });
    const rollbackAlarms = new RollbackAlarms(this, 'RollbackAlarms', { settings, alb: loadBalancer.alb });
    const runtimeConfig = new RuntimeConfig(this, 'RuntimeConfig', {
      settings,
      rollbackAlarms: [rollbackAlarms.gameErrors, rollbackAlarms.latency],
    });

    const issuer = `https://cognito-idp.${this.region}.amazonaws.com/${this.permanent.userPoolId}`;
    const oidcEnvironment = {
      OIDC_ISSUER: issuer,
      OIDC_JWKS_URL: `${issuer}/.well-known/jwks.json`,
      OIDC_CLIENT_ID: this.permanent.webClientId,
    };
    const serviceUrl = (name: ServiceName) => `http://${name}:${SERVICE_PORT}`;
    const databaseEnvironment = (name: ServiceName) => ({
      DB_HOST: this.permanent.databaseHost,
      DB_USER: name,
      DB_NAME: name,
      DB_CA_FILE: DATABASE_CA_FILE,
    });

    const rustService = (name: ServiceName, environment: Record<string, string>) => {
      const service = new FargateService(this, `Service-${name}`, {
        settings,
        cluster,
        vpc,
        name,
        imageTag,
        port: SERVICE_PORT,
        discoverable: true,
        runtimeConfig,
        readonlyRootFilesystem: true,
        healthCheckCommand: `wget -q -O /dev/null http://127.0.0.1:${SERVICE_PORT}/health || exit 1`,
        environment: { ...oidcEnvironment, APPCONFIG_URL: runtimeConfig.agentUrl, ...environment },
      });
      service.scaleOnCpu(settings, CPU_TARGET_PERCENT);
      return service;
    };
    const webProps: FargateServiceProps = {
      settings,
      cluster,
      vpc,
      name: 'web',
      imageTag,
      port: WEB_PORT,
      discoverable: false,
      healthCheckGracePeriod: WEB_HEALTH_CHECK_GRACE,
      runtimeConfig,
      environment: {
        ...oidcEnvironment,
        ORIGIN: playUrl,
        GAME_URL: serviceUrl('game'),
        LIBRARY_URL: serviceUrl('library'),
        HOSTS_URL: serviceUrl('hosts'),
        SESSIONS_TABLE: sessionsTable.tableName,
        OIDC_AUTHORIZE_URL: `${authUrl}/oauth2/authorize`,
        OIDC_TOKEN_URL: `${authUrl}/oauth2/token`,
        OIDC_LOGOUT_URL: `${authUrl}/logout`,
        AWS_REGION: this.region,
        ACTIVITY_TABLE: activityTable.tableName,
        ECS_CLUSTER: cluster.clusterName,
        APPCONFIG_URL: runtimeConfig.agentUrl,
        APPCONFIG_APPLICATION_ID: runtimeConfig.application.applicationId,
        APPCONFIG_ENVIRONMENT_ID: runtimeConfig.environment.environmentId,
        GAME_LOOP_ARN: this.workflows.gameLoop.stateMachineArn,
        PUBLISH_STATE_MACHINE_ARN: this.workflows.publishTemplate.stateMachineArn,
        AURORA_CLUSTER_ID,
        BACKUP_VAULT_NAME,
      },
    };

    const services: Record<ServiceName, FargateService> = {
      hosts: rustService('hosts', databaseEnvironment('hosts')),
      library: rustService('library', {
        ...databaseEnvironment('library'),
        HOSTS_URL: serviceUrl('hosts'),
        LIBRARY_QUEUE_URL: this.messaging.libraryCommands.queueUrl,
        PUBLISH_STATE_MACHINE_ARN: this.workflows.publishTemplate.stateMachineArn,
      }),
      game: rustService('game', {
        GAME_TABLE: gameTable.tableName,
        LIBRARY_URL: serviceUrl('library'),
        HOSTS_URL: serviceUrl('hosts'),
        EVENT_BUS_NAME: this.messaging.bus.eventBusName,
      }),
      web: new FargateService(this, 'Service-web', webProps),
    };
    this.connectServices(services);
    this.grantServices(services, cluster, runtimeConfig);

    const webTargets = loadBalancer.addService(services.web.service, WEB_PORT);
    this.targetGroupArn = webTargets.targetGroupArn;
    services.web.scaling.scaleOnRequestCount('Requests', {
      requestsPerTarget: WEB_REQUESTS_PER_TARGET,
      targetGroup: webTargets,
      scaleOutCooldown: SCALE_OUT_COOLDOWN,
      scaleInCooldown: SCALE_IN_COOLDOWN,
    });

    if (settings.edge) {
      new Edge(this, 'Edge', {
        zoneName: config.zoneName,
        hostedZoneId: props.hostedZoneId,
        playCertificateArn: props.playCertificateArn,
        alb: loadBalancer.alb,
        mediaBucket: this.permanent.mediaBucket,
      });
    }

    const oneOffTasks = new OneOffTasks(this, {
      settings,
      permanent: this.permanent,
      loadBalancer,
      imageTag,
      originUrl,
      playUrl,
      databaseCaFile: DATABASE_CA_FILE,
    });

    new Observability(this, 'Observability', {
      settings,
      alb: loadBalancer.alb,
      availabilityZones: this.zones,
      webTargets,
      services: {
        web: services.web.service,
        game: services.game.service,
        library: services.library.service,
        hosts: services.hosts.service,
      },
      deadLetterQueues: [this.messaging.libraryDeadLetters, this.messaging.eventDeadLetters],
      stateMachines: { GameLoop: this.workflows.gameLoop, PublishTemplate: this.workflows.publishTemplate },
      rollbackAlarms,
    });

    new CfnOutput(this, 'ClusterName', { value: cluster.clusterName });
    new CfnOutput(this, 'GameLoopArn', { value: this.workflows.gameLoop.stateMachineArn });
    new CfnOutput(this, 'PublishTemplateArn', { value: this.workflows.publishTemplate.stateMachineArn });
    new CfnOutput(this, 'ConfigApplicationId', { value: runtimeConfig.application.applicationId });
    new CfnOutput(this, 'RolloutStrategyId', { value: runtimeConfig.gradualStrategy.deploymentStrategyId });
    for (const taskId of ONE_OFF_TASK_IDS) {
      new CfnOutput(this, `${taskId}SecurityGroupId`, { value: oneOffTasks.securityGroups[taskId].securityGroupId });
      new CfnOutput(this, `${taskId}TaskFamily`, { value: oneOffTasks.taskDefinitions[taskId].family });
    }
  }

  /** The base implementation looks the zones up in AWS during synthesis. */
  get availabilityZones(): string[] {
    return this.zones;
  }

  private connectServices(services: Record<ServiceName, FargateService>) {
    const calls: [ServiceName, ServiceName][] = [
      ['web', 'game'],
      ['web', 'library'],
      ['web', 'hosts'],
      ['game', 'library'],
      ['game', 'hosts'],
      ['library', 'hosts'],
    ];
    for (const [caller, callee] of calls) {
      services[caller].service.connections.allowTo(
        services[callee].service,
        ec2.Port.tcp(SERVICE_PORT),
        `${caller} to ${callee}`,
      );
      // The name of the callee has to exist when the proxy of the caller starts.
      services[caller].service.node.addDependency(services[callee].service);
    }
    for (const name of ['library', 'hosts'] as const) {
      services[name].service.connections.allowTo(
        this.permanent.databaseSecurityGroup,
        ec2.Port.tcp(DATABASE_PORT),
        `${name} tasks`,
      );
    }
  }

  private grantServices(services: Record<ServiceName, FargateService>, cluster: ecs.ICluster, config: RuntimeConfig) {
    const { gameTable, activityTable, sessionsTable, databaseClusterArn } = this.permanent;
    const { gameLoop, publishTemplate } = this.workflows;
    const allow = (name: ServiceName, actions: string[], resources: string[], conditions?: iam.Conditions) =>
      services[name].taskRole.addToPrincipalPolicy(new iam.PolicyStatement({ actions, resources, conditions }));

    allow(
      'game',
      ['dynamodb:DescribeTable', 'dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:Query', 'dynamodb:UpdateItem'],
      [gameTable.tableArn],
    );
    allow('game', ['events:PutEvents'], [this.messaging.bus.eventBusArn]);
    // Task token actions do not support resource-level permissions.
    allow('game', ['states:SendTaskSuccess'], ['*']);

    allow('library', ['rds-db:connect'], [this.permanent.databaseUserArn('library')]);
    allow(
      'library',
      ['sqs:DeleteMessage', 'sqs:ReceiveMessage'],
      [this.messaging.libraryCommands.queueArn],
    );
    allow('library', ['states:StartExecution'], [publishTemplate.stateMachineArn]);
    allow('library', ['states:SendTaskFailure', 'states:SendTaskSuccess'], ['*']);

    allow('hosts', ['rds-db:connect'], [this.permanent.databaseUserArn('hosts')]);

    allow(
      'web',
      ['dynamodb:DeleteItem', 'dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem'],
      [sessionsTable.tableArn],
    );
    allow('web', ['dynamodb:Query'], [activityTable.tableArn]);
    this.grantAdminPages(allow, cluster, config, databaseClusterArn, [gameLoop, publishTemplate]);
  }

  /** Admin pages: read-only, except for configuration changes. */
  private grantAdminPages(
    allow: (name: ServiceName, actions: string[], resources: string[], conditions?: iam.Conditions) => void,
    cluster: ecs.ICluster,
    config: RuntimeConfig,
    databaseClusterArn: string,
    stateMachines: sfn.StateMachine[],
  ) {
    const ecsArn = (resource: string) =>
      this.formatArn({ service: 'ecs', resource, resourceName: `${cluster.clusterName}/*` });
    allow('web', ['ecs:DescribeServices'], [ecsArn('service')]);
    allow('web', ['ecs:DescribeTasks'], [ecsArn('task')]);
    allow('web', ['ecs:ListServices', 'ecs:ListTasks'], ['*'], { ArnEquals: { 'ecs:cluster': cluster.clusterArn } });

    allow('web', ['rds:DescribeDBClusters'], [databaseClusterArn]);
    allow(
      'web',
      ['rds:DescribeDBInstances'],
      [this.formatArn({ service: 'rds', resource: 'db', resourceName: '*', arnFormat: ArnFormat.COLON_RESOURCE_NAME })],
    );

    allow('web', ['states:ListExecutions'], stateMachines.map(({ stateMachineArn }) => stateMachineArn));
    allow(
      'web',
      ['states:GetExecutionHistory'],
      stateMachines.map(({ stateMachineName }) =>
        this.formatArn({
          service: 'states',
          resource: 'execution',
          resourceName: `${stateMachineName}:*`,
          arnFormat: ArnFormat.COLON_RESOURCE_NAME,
        }),
      ),
    );

    const application = this.formatArn({
      service: 'appconfig',
      resource: 'application',
      resourceName: config.application.applicationId,
    });
    const environment = `${application}/environment/${config.environment.environmentId}`;
    const profiles = `${application}/configurationprofile/*`;
    allow(
      'web',
      [
        'appconfig:CreateHostedConfigurationVersion',
        'appconfig:GetHostedConfigurationVersion',
        'appconfig:ListConfigurationProfiles',
        'appconfig:ListDeployments',
        'appconfig:ListHostedConfigurationVersions',
        'appconfig:StartDeployment',
        'appconfig:StopDeployment',
      ],
      [
        application,
        environment,
        `${environment}/deployment/*`,
        profiles,
        this.formatArn({ service: 'appconfig', resource: 'deploymentstrategy', resourceName: '*' }),
      ],
    );

    allow(
      'web',
      ['backup:ListRecoveryPointsByBackupVault'],
      [this.formatArn({ service: 'backup', resource: `backup-vault:${BACKUP_VAULT_NAME}` })],
    );
    // Actions without resource-level permissions.
    allow(
      'web',
      [
        'appconfig:ListDeploymentStrategies',
        'application-autoscaling:DescribeScalingActivities',
        'backup:ListBackupJobs',
        'backup:ListRestoreJobs',
        'cloudwatch:DescribeAlarms',
        'cloudwatch:GetMetricData',
        'elasticloadbalancing:DescribeTargetGroups',
        'elasticloadbalancing:DescribeTargetHealth',
      ],
      ['*'],
    );
  }
}
