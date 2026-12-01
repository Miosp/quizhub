import { Stack } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as iam from 'aws-cdk-lib/aws-iam';
import { EnvironmentSettings } from './environments';
import { RUNTIME_PLATFORM, containerLogs, repositoryImage } from './fargate-service';
import { HTTPS_PORT, LoadBalancer } from './load-balancer';
import { OneOffTaskId, taskFamily } from './names';
import { DATABASE_PORT, PermanentResources } from './permanent-resources';

const MIGRATE_SIZE = { cpu: 256, memoryLimitMiB: 512 };
const LOADGEN_SIZE = { cpu: 2048, memoryLimitMiB: 4096 };
const RESULTS_PREFIX = 'k6/';

export interface OneOffTasksProps {
  readonly settings: EnvironmentSettings;
  readonly permanent: PermanentResources;
  readonly loadBalancer: LoadBalancer;
  readonly imageTag: string;
  readonly originUrl: string;
  readonly playUrl: string;
  readonly databaseCaFile: string;
}

/** Tasks started by CI or by hand. Created directly in the stack, which fixes the role name prefixes. */
export class OneOffTasks {
  readonly securityGroups: Record<OneOffTaskId, ec2.SecurityGroup>;
  readonly taskDefinitions: Record<OneOffTaskId, ecs.FargateTaskDefinition>;

  constructor(stack: Stack, props: OneOffTasksProps) {
    const { permanent } = props;
    const securityGroup = (id: OneOffTaskId) =>
      new ec2.SecurityGroup(stack, `${id}SecurityGroup`, { vpc: permanent.vpc, description: `${id} task` });
    const task = (id: OneOffTaskId, size: typeof MIGRATE_SIZE, container: Partial<ecs.ContainerDefinitionOptions>) => {
      const definition = new ecs.FargateTaskDefinition(stack, id, {
        family: taskFamily(props.settings.name, id),
        runtimePlatform: RUNTIME_PLATFORM,
        ...size,
      });
      const name = id.toLowerCase();
      definition.addContainer(name, {
        image: repositoryImage(stack, name, props.imageTag),
        logging: containerLogs(stack, `${id}Logs`, name),
        ...container,
      });
      return definition;
    };

    this.securityGroups = { Migrate: securityGroup('Migrate'), Loadgen: securityGroup('Loadgen') };
    this.securityGroups.Migrate.connections.allowTo(
      permanent.databaseSecurityGroup,
      ec2.Port.tcp(DATABASE_PORT),
      'migrate task',
    );
    props.loadBalancer.alb.connections.allowFrom(
      this.securityGroups.Loadgen,
      ec2.Port.tcp(HTTPS_PORT),
      'load generator',
    );

    this.taskDefinitions = {
      Migrate: task('Migrate', MIGRATE_SIZE, {
        environment: { DB_HOST: permanent.databaseHost, DB_CA_FILE: props.databaseCaFile },
        secrets: { DB_ADMIN_SECRET: ecs.Secret.fromSecretsManager(permanent.masterSecret) },
        readonlyRootFilesystem: true,
      }),
      Loadgen: task('Loadgen', LOADGEN_SIZE, {
        environment: {
          SCENARIO: 'smoke',
          BASE_URL: props.originUrl,
          PUBLIC_ORIGIN: props.playUrl,
          RESULTS_BUCKET: permanent.resultsBucket.bucketName,
          RESULTS_PREFIX,
          ENVIRONMENT: props.settings.name,
        },
      }),
    };
    this.taskDefinitions.Loadgen.addToTaskRolePolicy(
      new iam.PolicyStatement({
        actions: ['s3:PutObject'],
        resources: [permanent.resultsBucket.arnForObjects(`${RESULTS_PREFIX}*`)],
      }),
    );
  }
}
