import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { context as featureFlags } from '../cdk.json';
import { CONFIG } from '../lib/config';
import { EnvironmentName } from '../lib/services/environments';
import { LAMBDA_NAMES, PLAY_SERVICE_NAMES, SERVICE_NAMES } from '../lib/services/names';
import { addServicesStack } from '../lib/session-stacks';
import {
  ALL_DEPLOYED,
  IMAGE_TAG,
  ORIGIN_CERTIFICATE_ARN,
  PLAY_CERTIFICATE_ARN,
  Statement,
  actionsOf,
  expectTagged,
  identityStatements,
  lambdaArtifacts,
  servicesStack,
  servicesTemplate,
} from './fixtures';

const MODES = ['dev', 'demo'] as const;
const DEPLOY_BLOCKERS = ['DeployBlockedMissingImageTag', 'DeployBlockedMissingLambdaBinaries'];

const TEMPLATES: Record<EnvironmentName, Template> = {
  dev: servicesTemplate('dev'),
  demo: servicesTemplate('demo'),
  integ: servicesTemplate('integ'),
};

/** Actions AWS offers no resource-level permissions for. */
const ALLOWED_UNSCOPED_ACTIONS = [
  'appconfig:ListDeploymentStrategies',
  'application-autoscaling:DescribeScalingActivities',
  'backup:ListBackupJobs',
  'backup:ListRestoreJobs',
  'cloudwatch:DescribeAlarms',
  'cloudwatch:GetMetricData',
  'ecr:GetAuthorizationToken',
  'elasticloadbalancing:DescribeTargetGroups',
  'elasticloadbalancing:DescribeTargetHealth',
  'rekognition:DetectModerationLabels',
  'states:SendTaskFailure',
  'states:SendTaskSuccess',
];

const resources = (template: Template, type: string) =>
  Object.entries(template.findResources(type)).map(([id, resource]) => ({ id, ...resource }) as Record<string, any>);

const containersOf = (template: Template, family: string) => {
  const [definition] = resources(template, 'AWS::ECS::TaskDefinition').filter(
    ({ Properties }) => Properties.Family === family,
  );
  return definition.Properties.ContainerDefinitions as Record<string, any>[];
};

const environmentOf = (container: Record<string, any>): Record<string, unknown> =>
  Object.fromEntries(container.Environment.map(({ Name, Value }: any) => [Name, Value]));

const statementsOfRole = (template: Template, rolePrefix: RegExp): Statement[] =>
  resources(template, 'AWS::IAM::Policy')
    .filter(({ Properties }) => Properties.Roles.some(({ Ref }: { Ref: string }) => rolePrefix.test(Ref)))
    .flatMap(({ Properties }) => Properties.PolicyDocument.Statement);

const actionsOfRole = (template: Template, rolePrefix: RegExp) =>
  statementsOfRole(template, rolePrefix).flatMap(actionsOf).sort();

const taskRole = (service: string) => new RegExp(`^Service${service}TaskTaskRole`);

describe('app', () => {
  const appWith = (context: object) => new App({ context: { ...featureFlags, ...context } });

  test('has no per-session stack without an environment', () => {
    expect(addServicesStack(appWith({}), { ...CONFIG, deployed: ALL_DEPLOYED })).toBeUndefined();
  });

  test('rejects unknown environments', () => {
    expect(() => addServicesStack(appWith({ env: 'prod' }), CONFIG)).toThrow('"env" must be one of');
  });

  test('refuses to continue without recorded certificates', () => {
    expect(() => addServicesStack(appWith({ env: 'dev' }), { ...CONFIG, deployed: {} })).toThrow('recorded');
  });

  test.each(MODES)('synthesis of %s needs no lookups and no other stack', (env) => {
    const stack = servicesStack(env);
    expect(stack.stackName).toBe(`Services-${env}`);
    expect(stack.dependencies).toEqual([]);
    expect((stack.node.root as App).synth().manifest.missing ?? []).toEqual([]);
  });

  test.each(MODES)('synthesis of %s is deterministic', (env) => {
    expect(Template.fromStack(servicesStack(env)).toJSON()).toEqual(TEMPLATES[env].toJSON());
  });
});

describe('deployment guard', () => {
  const blockersOf = (stack: ReturnType<typeof servicesStack>) => {
    const parameters = Object.entries(Template.fromStack(stack).findParameters('*'));
    for (const [id, parameter] of parameters) {
      if (id.startsWith('DeployBlocked')) expect(parameter).not.toHaveProperty('Default');
    }
    return parameters.map(([id]) => id).filter((id) => id.startsWith('DeployBlocked'));
  };

  test('blocks placeholders and a missing image tag', () => {
    expect(blockersOf(servicesStack('dev', { imageTag: '' })).sort()).toEqual(DEPLOY_BLOCKERS);
  });

  test('one missing binary is enough', () => {
    const lambdaArtifactsDir = lambdaArtifacts(LAMBDA_NAMES.slice(1));
    expect(blockersOf(servicesStack('dev', { lambdaArtifactsDir }))).toEqual(['DeployBlockedMissingLambdaBinaries']);
  });

  test('a complete build can be deployed', () => {
    expect(blockersOf(servicesStack('dev', { lambdaArtifactsDir: lambdaArtifacts() }))).toEqual([]);
  });
});

describe('modes', () => {
  test.each([
    ['dev', 2, 1, 3, 'FARGATE_SPOT'],
    ['demo', 3, 3, 12, 'FARGATE'],
  ] as const)(
    '%s runs at least %i tasks of the services players use, %i of the others, up to %i, on %s',
    (env, playMin, otherMin, max, capacityProvider) => {
      const minimum = (name: string) => (PLAY_SERVICE_NAMES.includes(name as never) ? playMin : otherMin);
      const services = resources(TEMPLATES[env], 'AWS::ECS::Service');
      expect(services.map(({ Properties }) => Properties.ServiceName).sort()).toEqual([...SERVICE_NAMES].sort());
      for (const { Properties } of services) {
        expect(Properties.DesiredCount).toBe(minimum(Properties.ServiceName));
        expect(Properties.CapacityProviderStrategy).toEqual([{ CapacityProvider: capacityProvider, Weight: 1 }]);
      }
      const targets = resources(TEMPLATES[env], 'AWS::ApplicationAutoScaling::ScalableTarget');
      expect(targets).toHaveLength(SERVICE_NAMES.length);
      for (const { Properties } of targets) {
        const service = JSON.stringify(Properties.ResourceId).match(/Service(\w+?)Service/)?.[1] ?? '';
        expect(SERVICE_NAMES).toContain(service);
        expect(Properties).toMatchObject({ MinCapacity: minimum(service), MaxCapacity: max });
      }
    },
  );

  test('players only use web and game', () => {
    expect([...PLAY_SERVICE_NAMES].sort()).toEqual(['game', 'web']);
  });

  test.each(['dev', 'demo'] as const)('the game loop of %s only scales the services players use', (env) => {
    const [machine] = resources(TEMPLATES[env], 'AWS::StepFunctions::StateMachine').filter(({ Properties }) =>
      JSON.stringify(Properties.DefinitionString).includes('RaiseMinimum'),
    );
    const definition = JSON.stringify(machine.Properties.DefinitionString);
    expect(definition).toContain('[\\"web\\",\\"game\\"]');
    expect(definition).not.toMatch(/library|hosts/);
  });

  test.each([
    ['dev', 2, 2],
    ['demo', 6, 3],
  ] as const)('the game loop of %s raises the services players use to %i and returns them to %i', (env, raised, restored) => {
    const [machine] = resources(TEMPLATES[env], 'AWS::StepFunctions::StateMachine').filter(({ Properties }) =>
      JSON.stringify(Properties.DefinitionString).includes('RaiseMinimum'),
    );
    // Tokens such as the cluster name become placeholders, which leaves the definition valid JSON.
    const parts: unknown[] = machine.Properties.DefinitionString['Fn::Join'][1];
    const definition = JSON.parse(parts.map((part) => (typeof part === 'string' ? part : 'TOKEN')).join(''));
    const minimumOf = (state: string): number | undefined => {
      const find = (node: unknown): number | undefined => {
        if (!node || typeof node !== 'object') return undefined;
        const states = (node as { States?: Record<string, { Arguments?: { MinCapacity?: number } }> }).States;
        if (states?.[state]) return states[state].Arguments?.MinCapacity;
        for (const child of Object.values(node)) {
          const found = find(child);
          if (found !== undefined) return found;
        }
        return undefined;
      };
      return find(definition);
    };
    expect(minimumOf('RaiseMinimum')).toBe(raised);
    expect(minimumOf('RestoreMinimum')).toBe(restored);
  });

  test('only demo pays for 20-second metrics', () => {
    const resolutions = (env: EnvironmentName) =>
      resources(TEMPLATES[env], 'AWS::ECS::Service').map(
        ({ Properties }) => Properties.Monitoring?.MetricConfigurations[0].ResolutionSeconds,
      );
    expect(new Set(resolutions('demo'))).toEqual(new Set([20]));
    expect(new Set(resolutions('dev'))).toEqual(new Set([undefined]));
  });

  test.each([
    ['dev', 'ECSServiceAverageCPUUtilization'],
    ['demo', 'ECSServiceAverageCPUUtilizationHighResolution'],
  ] as const)('%s scales on %s', (env, PredefinedMetricType) => {
    const cpuPolicies = resources(TEMPLATES[env], 'AWS::ApplicationAutoScaling::ScalingPolicy')
      .map(({ Properties }) => Properties.TargetTrackingScalingPolicyConfiguration)
      .filter(({ PredefinedMetricSpecification }) => !PredefinedMetricSpecification.ResourceLabel);
    expect(cpuPolicies).toHaveLength(3);
    for (const policy of cpuPolicies) {
      expect(policy).toEqual({
        PredefinedMetricSpecification: { PredefinedMetricType },
        TargetValue: 50,
        ScaleOutCooldown: 60,
        ScaleInCooldown: 300,
      });
    }
  });

  test('the integration test stack has no edge and no DNS records', () => {
    TEMPLATES.integ.resourceCountIs('AWS::CloudFront::Distribution', 0);
    TEMPLATES.integ.resourceCountIs('AWS::Route53::RecordSet', 0);
  });
});

describe.each(MODES)('%s', (env) => {
  const template = TEMPLATES[env];

  describe('network', () => {
    test('has no NAT gateway, VPC or subnet of its own', () => {
      for (const type of ['AWS::EC2::NatGateway', 'AWS::EC2::VPC', 'AWS::EC2::Subnet', 'AWS::EC2::VPCEndpoint']) {
        template.resourceCountIs(type, 0);
      }
    });

    test('no security group is open to the internet', () => {
      const rules = [
        ...resources(template, 'AWS::EC2::SecurityGroupIngress').map(({ Properties }) => Properties),
        ...resources(template, 'AWS::EC2::SecurityGroup').flatMap(
          ({ Properties }) => Properties.SecurityGroupIngress ?? [],
        ),
      ];
      expect(rules.length).toBeGreaterThan(0);
      for (const rule of rules) {
        expect(rule).not.toHaveProperty('CidrIp');
        expect(rule).not.toHaveProperty('CidrIpv6');
      }
    });

    test('service calls are limited to the allowed pairs', () => {
      const descriptions = resources(template, 'AWS::EC2::SecurityGroupIngress')
        .filter(({ Properties }) => Properties.FromPort === 8080)
        .map(({ Properties }) => Properties.Description);
      expect(descriptions.sort()).toEqual([
        'game to hosts',
        'game to library',
        'library to hosts',
        'web to game',
        'web to hosts',
        'web to library',
      ]);
    });

    test('only library, hosts and migrate reach the database', () => {
      const database = { 'Fn::GetStackOutput': { StackName: 'Data', OutputName: 'AuroraSecurityGroupId' } };
      const rules = resources(template, 'AWS::EC2::SecurityGroupIngress').filter(
        ({ Properties }) => JSON.stringify(Properties.GroupId) === JSON.stringify(database),
      );
      expect(rules.map(({ Properties }) => Properties.Description).sort()).toEqual([
        'hosts tasks',
        'library tasks',
        'migrate task',
      ]);
      for (const { Properties } of rules) expect(Properties).toMatchObject({ FromPort: 5432, ToPort: 5432 });
    });
  });

  describe('load balancer', () => {
    test('is internal with HTTPS as its only listener', () => {
      template.hasResourceProperties('AWS::ElasticLoadBalancingV2::LoadBalancer', {
        Scheme: 'internal',
        Subnets: [1, 2, 3].map((n) => ({
          'Fn::GetStackOutput': { StackName: 'Network', OutputName: `PrivateSubnet${n}Id` },
        })),
      });
      template.resourceCountIs('AWS::ElasticLoadBalancingV2::Listener', 1);
      template.hasResourceProperties('AWS::ElasticLoadBalancingV2::Listener', {
        Port: 443,
        Protocol: 'HTTPS',
        Certificates: [{ CertificateArn: ORIGIN_CERTIFICATE_ARN }],
        SslPolicy: 'ELBSecurityPolicy-TLS13-1-2-Res-PQ-2025-09',
      });
    });

    test('is not protected against deletion', () => {
      const [{ Properties }] = resources(template, 'AWS::ElasticLoadBalancingV2::LoadBalancer');
      expect(Properties.LoadBalancerAttributes).toContainEqual({ Key: 'deletion_protection.enabled', Value: 'false' });
    });

    test('accepts CloudFront and the load generator on 443 only', () => {
      const [albGroup] = resources(template, 'AWS::EC2::SecurityGroup').filter(({ id }) => id.startsWith('LoadBalancer'));
      expect(albGroup.Properties.SecurityGroupIngress).toBeUndefined();
      const rules = resources(template, 'AWS::EC2::SecurityGroupIngress')
        .map(({ Properties }) => Properties)
        .filter(({ GroupId }) => GroupId['Fn::GetAtt']?.[0] === albGroup.id);
      expect(rules).toHaveLength(2);
      expect(rules).toContainEqual(expect.objectContaining({ SourcePrefixListId: 'pl-a3a144ca' }));
      expect(rules).toContainEqual(expect.objectContaining({ Description: 'load generator' }));
      for (const rule of rules) expect(rule).toMatchObject({ FromPort: 443, ToPort: 443, IpProtocol: 'tcp' });
    });

    test('checks and drains targets quickly', () => {
      template.hasResourceProperties('AWS::ElasticLoadBalancingV2::TargetGroup', {
        HealthCheckPath: '/health',
        HealthCheckIntervalSeconds: 10,
        HealthyThresholdCount: 2,
        UnhealthyThresholdCount: 2,
        TargetGroupAttributes: Match.arrayWith([
          { Key: 'deregistration_delay.timeout_seconds', Value: '30' },
        ]),
      });
    });
  });

  describe('CloudFront', () => {
    const { DistributionConfig: distribution } = resources(template, 'AWS::CloudFront::Distribution')[0].Properties;
    const behavior = (pattern: string) =>
      distribution.CacheBehaviors.find(({ PathPattern }: { PathPattern: string }) => PathPattern === pattern);

    test('serves play. with the edge certificate', () => {
      expect(distribution.Aliases).toEqual(['play.quizhub.ludwina.top']);
      expect(distribution.ViewerCertificate.AcmCertificateArn).toBe(PLAY_CERTIFICATE_ARN);
    });

    test('reaches the load balancer over HTTPS by its certificate name', () => {
      template.hasResourceProperties('AWS::CloudFront::VpcOrigin', {
        VpcOriginEndpointConfig: { OriginProtocolPolicy: 'https-only' },
      });
      const origin = distribution.Origins.find(({ VpcOriginConfig }: any) => VpcOriginConfig);
      expect(origin.DomainName).toBe('origin.quizhub.ludwina.top');
    });

    test('never caches by default and hides the viewer host from the origin', () => {
      expect(distribution.DefaultCacheBehavior).toMatchObject({
        CachePolicyId: '4135ea2d-6df8-44a3-9df3-4b5a84be39ad',
        OriginRequestPolicyId: 'b689b0a8-53d0-40ab-baf2-68738e2966ac',
        ViewerProtocolPolicy: 'redirect-to-https',
      });
    });

    test('reads public media from the bucket with origin access control', () => {
      const origin = distribution.Origins.find(({ S3OriginConfig }: any) => S3OriginConfig);
      expect(origin).toHaveProperty('OriginAccessControlId');
      expect(behavior('public/*').TargetOriginId).toBe(origin.Id);
    });

    test('caches nothing that could be personal', () => {
      const patterns = distribution.CacheBehaviors.map(({ PathPattern }: { PathPattern: string }) => PathPattern);
      expect(patterns.sort()).toEqual(['_app/immutable/*', 'public/*']);
    });

    test('only play. and origin. get records', () => {
      const records = resources(template, 'AWS::Route53::RecordSet').map(
        ({ Properties }) => `${Properties.Type} ${Properties.Name}`,
      );
      expect(records.sort()).toEqual([
        'A origin.quizhub.ludwina.top.',
        'A play.quizhub.ludwina.top.',
        'AAAA play.quizhub.ludwina.top.',
      ]);
    });
  });

  describe('tasks', () => {
    test.each(SERVICE_NAMES)('%s runs the pinned image on ARM', (name) => {
      template.hasResourceProperties('AWS::ECS::TaskDefinition', {
        Family: `quizhub-${env}-${name}`,
        Cpu: '512',
        Memory: '1024',
        RuntimePlatform: { CpuArchitecture: 'ARM64', OperatingSystemFamily: 'LINUX' },
      });
      const [app] = containersOf(template, `quizhub-${env}-${name}`);
      expect(JSON.stringify(app.Image)).toContain(`quizhub/${name}:${IMAGE_TAG}`);
      expect(app).toMatchObject({ Cpu: 192, Memory: 640, StopTimeout: 45 });
    });

    test.each(SERVICE_NAMES)('%s is spread, rolled back and drained', (name) => {
      template.hasResourceProperties('AWS::ECS::Service', {
        ServiceName: name,
        AvailabilityZoneRebalancing: 'ENABLED',
        DeploymentConfiguration: {
          MinimumHealthyPercent: 100,
          MaximumPercent: 200,
          DeploymentCircuitBreaker: { Enable: true, Rollback: true },
        },
        NetworkConfiguration: { AwsvpcConfiguration: { AssignPublicIp: 'ENABLED' } },
      });
    });

    test.each(['game', 'library', 'hosts'])('%s is discoverable with a 2 second limit', (name) => {
      template.hasResourceProperties('AWS::ECS::Service', {
        ServiceName: name,
        ServiceConnectConfiguration: {
          Services: [
            {
              PortName: name,
              ClientAliases: [{ DnsName: name, Port: 8080 }],
              Timeout: { PerRequestTimeoutSeconds: 2 },
            },
          ],
        },
      });
    });

    test.each(['game', 'library', 'hosts'])('%s is checked inside the container, as no load balancer does it', (name) => {
      const [app] = containersOf(template, `quizhub-${env}-${name}`);
      expect(app.HealthCheck.Command.join(' ')).toContain('http://127.0.0.1:8080/health');
    });

    test('every service has one fixed version of the AppConfig agent', () => {
      const withAgent = SERVICE_NAMES.filter((name) =>
        containersOf(template, `quizhub-${env}-${name}`).some(({ Image }) => /aws-appconfig-agent:\d+\.\d+\.\d+$/.test(Image)),
      );
      expect([...withAgent].sort()).toEqual([...SERVICE_NAMES].sort());
    });

    const RUST = ['APPCONFIG_URL', 'OIDC_CLIENT_ID', 'OIDC_ISSUER', 'OIDC_JWKS_URL', 'PORT'];
    const DATABASE = ['DB_CA_FILE', 'DB_HOST', 'DB_NAME', 'DB_USER'];
    test.each([
      ['game', [...RUST, 'EVENT_BUS_NAME', 'GAME_TABLE', 'HOSTS_URL', 'LIBRARY_URL']],
      ['library', [...RUST, ...DATABASE, 'HOSTS_URL', 'LIBRARY_QUEUE_URL', 'PUBLISH_STATE_MACHINE_ARN']],
      ['hosts', [...RUST, ...DATABASE]],
      [
        'web',
        [
          'ACTIVITY_TABLE',
          'APPCONFIG_APPLICATION_ID',
          'APPCONFIG_ENVIRONMENT_ID',
          'APPCONFIG_URL',
          'AURORA_CLUSTER_ID',
          'AWS_REGION',
          'BACKUP_VAULT_NAME',
          'ECS_CLUSTER',
          'GAME_LOOP_ARN',
          'GAME_URL',
          'HOSTS_URL',
          'LIBRARY_URL',
          'OIDC_AUTHORIZE_URL',
          'OIDC_CLIENT_ID',
          'OIDC_ISSUER',
          'OIDC_JWKS_URL',
          'OIDC_LOGOUT_URL',
          'OIDC_TOKEN_URL',
          'ORIGIN',
          'PORT',
          'PUBLISH_STATE_MACHINE_ARN',
          'SESSIONS_TABLE',
        ],
      ],
    ])('%s gets exactly its configuration', (name, variables) => {
      const [app] = containersOf(template, `quizhub-${env}-${name}`);
      expect(Object.keys(environmentOf(app)).sort()).toEqual([...variables].sort());
    });

    test('web is configured for the public address', () => {
      const [app] = containersOf(template, `quizhub-${env}-web`);
      expect(environmentOf(app)).toMatchObject({
        PORT: '3000',
        ORIGIN: 'https://play.quizhub.ludwina.top',
        GAME_URL: 'http://game:8080',
        OIDC_TOKEN_URL: 'https://auth.quizhub.ludwina.top/oauth2/token',
      });
    });

    test('migrate signs in as the master user with IAM, without any secret', () => {
      const [migrate] = containersOf(template, `quizhub-${env}-migrate`);
      expect(migrate.Secrets).toBeUndefined();
      expect(environmentOf(migrate)).toMatchObject({ DB_ADMIN_USER: 'postgres' });
      expect(Object.keys(environmentOf(migrate)).sort()).toEqual(['DB_ADMIN_USER', 'DB_CA_FILE', 'DB_HOST']);
      const connects = Object.values(template.findResources('AWS::IAM::Policy'))
        .flatMap((policy) => policy.Properties.PolicyDocument.Statement)
        .filter((statement: { Action: string }) => statement.Action === 'rds-db:connect')
        .map((statement: { Resource: unknown }) => JSON.stringify(statement.Resource));
      expect(connects.filter((resource: string) => resource.includes('"/postgres"'))).toHaveLength(1);
      for (const name of SERVICE_NAMES) {
        expect(containersOf(template, `quizhub-${env}-${name}`)[0].Secrets).toBeUndefined();
      }
    });

    test('the load generator is large enough for a join storm', () => {
      template.hasResourceProperties('AWS::ECS::TaskDefinition', {
        Family: `quizhub-${env}-loadgen`,
        Cpu: '2048',
        Memory: '4096',
      });
    });

    test('roles of one-off tasks have the names CI may pass', () => {
      const roles = resources(template, 'AWS::IAM::Role').map(({ id }) => id);
      for (const prefix of ['MigrateTaskRole', 'MigrateExecutionRole', 'LoadgenTaskRole', 'LoadgenExecutionRole']) {
        expect(roles.filter((id) => id.startsWith(prefix))).toHaveLength(1);
      }
    });
  });

  describe('messaging', () => {
    test('every queue is a dead-letter queue or has one', () => {
      const queues = resources(template, 'AWS::SQS::Queue');
      const deadLetterIds = queues.flatMap(({ Properties }) => Properties.RedrivePolicy?.deadLetterTargetArn['Fn::GetAtt'][0] ?? []);
      const withoutRedrive = queues.filter(({ Properties }) => !Properties.RedrivePolicy).map(({ id }) => id);
      expect(withoutRedrive.every((id) => deadLetterIds.includes(id) || id.includes('DeadLetters'))).toBe(true);
      template.hasResourceProperties('AWS::SQS::Queue', { RedrivePolicy: { maxReceiveCount: 3 } });
    });

    test('every rule and asynchronous function keeps failed events', () => {
      for (const { Properties } of resources(template, 'AWS::Events::Rule')) {
        for (const target of Properties.Targets) expect(target).toHaveProperty('DeadLetterConfig');
      }
      for (const id of ['Stats', 'ImageResize', 'ActivityLog']) {
        const [rust] = resources(template, 'AWS::Lambda::Function').filter(({ id: logicalId }) =>
          new RegExp(`^Functions${id}[0-9A-F]{8}$`).test(logicalId),
        );
        expect(rust.Properties).toHaveProperty('DeadLetterConfig');
      }
    });

    test('GameStarted starts the game loop', () => {
      template.hasResourceProperties('AWS::Events::Rule', {
        EventPattern: { source: ['quizhub.game'], 'detail-type': ['GameStarted'] },
        Targets: [Match.objectLike({ Arn: { Ref: 'GameLoop' } })],
      });
    });

    test('only uploads are resized, so resized images cause no loop', () => {
      template.hasResourceProperties('AWS::Events::Rule', {
        EventBusName: Match.absent(),
        EventPattern: {
          source: ['aws.s3'],
          'detail-type': ['Object Created'],
          detail: { object: { key: [{ prefix: 'uploads/' }] } },
        },
      });
    });

    test('library is swept rarely enough for the database to pause', () => {
      template.hasResourceProperties('AWS::Scheduler::Schedule', {
        ScheduleExpression: 'rate(20 minutes)',
        Target: Match.objectLike({ Input: '{"command":"Sweep","payload":{}}' }),
      });
    });
  });

  describe('AppConfig', () => {
    test('rolls back on two alarms', () => {
      const [{ Properties }] = resources(template, 'AWS::AppConfig::Environment');
      expect(Properties.Monitors).toHaveLength(2);
      for (const monitor of Properties.Monitors) expect(monitor).toHaveProperty('AlarmRoleArn');
    });

    test('has the four profiles, freeform ones with a JSON Schema', () => {
      const profiles = resources(template, 'AWS::AppConfig::ConfigurationProfile').map(({ Properties }) => [
        Properties.Name,
        Properties.Type,
        Properties.Validators?.map(({ Type }: { Type: string }) => Type),
      ]);
      expect(profiles.sort()).toEqual([
        ['features', 'AWS.AppConfig.FeatureFlags', undefined],
        ['game-settings', 'AWS.Freeform', ['JSON_SCHEMA']],
        ['plans', 'AWS.Freeform', ['JSON_SCHEMA']],
        ['resilience', 'AWS.Freeform', ['JSON_SCHEMA']],
      ]);
    });

    test('initial deployments are sequential, since an environment allows one at a time', () => {
      const deployments = resources(template, 'AWS::AppConfig::Deployment');
      const ids = deployments.map(({ id }) => id);
      const independent = deployments.filter(
        ({ DependsOn }) => ![DependsOn ?? []].flat().some((id: string) => ids.includes(id)),
      );
      expect(independent).toHaveLength(1);
    });

    test('sends deployment events to EventBridge', () => {
      template.hasResourceProperties('AWS::AppConfig::ExtensionAssociation', {
        ExtensionIdentifier: 'AWS.AppConfig.DeploymentNotificationsToEventBridge',
      });
    });

    test('changes go out at once or gradually, as the admin chooses by name', () => {
      const strategies = resources(template, 'AWS::AppConfig::DeploymentStrategy').map(({ Properties }) => Properties);
      expect(strategies).toHaveLength(2);
      const named = (name: string) => strategies.find(({ Name }) => Name === `quizhub-${env}-${name}`);
      expect(named('instant')).toMatchObject({
        GrowthFactor: 100,
        DeploymentDurationInMinutes: 0,
        FinalBakeTimeInMinutes: 0,
      });
      expect(named('gradual')).toMatchObject({
        GrowthFactor: 20,
        DeploymentDurationInMinutes: 5,
        FinalBakeTimeInMinutes: 5,
        GrowthType: 'LINEAR',
      });
    });
  });

  describe('Lambda', () => {
    test('all functions run on ARM with their own log group', () => {
      const functions = resources(template, 'AWS::Lambda::Function');
      expect(functions).toHaveLength(LAMBDA_NAMES.length);
      for (const { Properties } of functions) {
        expect(Properties).toMatchObject({
          Architectures: ['arm64'],
          Runtime: 'provided.al2023',
          Handler: 'bootstrap',
          LoggingConfig: { LogGroup: expect.anything() },
        });
        expect(Properties.VpcConfig).toBeUndefined();
      }
    });
  });

  describe('observability', () => {
    test('has one dashboard and the six alarms', () => {
      template.resourceCountIs('AWS::CloudWatch::Dashboard', 1);
      template.resourceCountIs('AWS::CloudWatch::Alarm', 6);
      for (const { Properties } of resources(template, 'AWS::CloudWatch::Alarm')) {
        expect(Properties.TreatMissingData).toBe('notBreaching');
      }
    });

    test('tasks are counted by a metric that does not depend on how often tasks report', () => {
      const [{ Properties }] = resources(template, 'AWS::CloudWatch::Dashboard');
      const body = JSON.stringify(Properties.DashboardBody);
      expect(body).toContain('LiveTaskCount');
      expect(body).not.toContain('SampleCount');
    });

    test('the dashboard shows the healthy web targets of every zone', () => {
      const [{ Properties }] = resources(template, 'AWS::CloudWatch::Dashboard');
      const targets = JSON.stringify(Properties.DashboardBody).match(/HealthyHostCount/g);
      expect(targets).toHaveLength(CONFIG.availabilityZones.length);
    });

    test('logs are kept for 7 days and deleted with the stack', () => {
      const groups = resources(template, 'AWS::Logs::LogGroup');
      expect(groups).toHaveLength(LAMBDA_NAMES.length + SERVICE_NAMES.length + 2);
      for (const group of groups) {
        expect(group.Properties.RetentionInDays).toBe(7);
        expect(group.DeletionPolicy).toBe('Delete');
      }
    });
  });

  describe('destruction', () => {
    test('nothing is retained', () => {
      const retained = Object.entries(template.toJSON().Resources)
        .filter(([, resource]: [string, any]) => /Retain|Snapshot/.test(resource.DeletionPolicy ?? ''))
        .map(([id]) => id);
      expect(retained).toEqual([]);
    });

    test('there are no custom resources, whose functions would leave logs behind', () => {
      const types = Object.values(template.toJSON().Resources).map(({ Type }: any) => Type as string);
      expect(types.filter((type) => /^Custom::|CustomResource/.test(type))).toEqual([]);
    });

    test('names that AWS blocks for a while after a deletion are generated', () => {
      for (const [type, property] of [
        ['AWS::SQS::Queue', 'QueueName'],
        ['AWS::StepFunctions::StateMachine', 'StateMachineName'],
        ['AWS::ECS::Cluster', 'ClusterName'],
        ['AWS::Lambda::Function', 'FunctionName'],
        ['AWS::IAM::Role', 'RoleName'],
        ['AWS::ElasticLoadBalancingV2::LoadBalancer', 'Name'],
      ]) {
        for (const { Properties } of resources(template, type)) expect(Properties).not.toHaveProperty(property);
      }
    });

    test('AppConfig does not refuse the deletion of recently used configuration', () => {
      for (const type of ['AWS::AppConfig::Environment', 'AWS::AppConfig::ConfigurationProfile']) {
        for (const { Properties } of resources(template, type)) {
          expect(Properties.DeletionProtectionCheck).toBe('BYPASS');
        }
      }
    });

    test('permanent resources are only referred to', () => {
      for (const type of ['AWS::RDS::DBCluster', 'AWS::DynamoDB::Table', 'AWS::S3::Bucket', 'AWS::Cognito::UserPool']) {
        template.resourceCountIs(type, 0);
      }
      expect(JSON.stringify(template.toJSON())).not.toContain('Fn::ImportValue');
    });
  });

  describe('permissions', () => {
    test('no wildcard actions', () => {
      const actions = identityStatements(template).flatMap(actionsOf);
      expect(actions.length).toBeGreaterThan(0);
      expect(actions.filter((action) => action.includes('*'))).toEqual([]);
    });

    test('no managed policies', () => {
      for (const { Properties } of resources(template, 'AWS::IAM::Role')) {
        expect(Properties.ManagedPolicyArns ?? []).toEqual([]);
      }
    });

    test('Resource "*" only for actions without resource-level permissions', () => {
      const unscoped = identityStatements(template).filter(
        ({ Resource, Condition }) => [Resource].flat().includes('*') && !Condition,
      );
      for (const action of unscoped.flatMap(actionsOf)) expect(ALLOWED_UNSCOPED_ACTIONS).toContain(action);
    });

    const AGENT = ['appconfig:GetLatestConfiguration', 'appconfig:StartConfigurationSession'];
    test.each([
      [
        'game',
        [
          ...AGENT,
          'dynamodb:DescribeTable',
          'dynamodb:GetItem',
          'dynamodb:PutItem',
          'dynamodb:Query',
          'dynamodb:UpdateItem',
          'events:PutEvents',
          'states:SendTaskSuccess',
        ],
      ],
      [
        'library',
        [
          ...AGENT,
          'rds-db:connect',
          'sqs:DeleteMessage',
          'sqs:ReceiveMessage',
          'states:SendTaskFailure',
          'states:SendTaskSuccess',
          'states:StartExecution',
        ],
      ],
      ['hosts', [...AGENT, 'rds-db:connect']],
    ])('%s can do exactly what it needs', (name, actions) => {
      expect(actionsOfRole(template, taskRole(name))).toEqual([...actions].sort());
    });

    test('each service signs in to the database as itself', () => {
      for (const name of ['library', 'hosts']) {
        const [connect] = statementsOfRole(template, taskRole(name)).filter((statement) =>
          actionsOf(statement).includes('rds-db:connect'),
        );
        expect(JSON.stringify(connect.Resource)).toContain(`/${name}"`);
      }
    });

    test('web only writes sessions and configuration', () => {
      const writes = statementsOfRole(template, taskRole('web'))
        .flatMap((statement) => actionsOf(statement).map((action) => ({ action, resource: JSON.stringify(statement.Resource) })))
        .filter(({ action }) => !/:(Get|List|Describe|Query|StartConfigurationSession)/.test(action));
      expect(writes.map(({ action }) => action).sort()).toEqual([
        'appconfig:CreateHostedConfigurationVersion',
        'appconfig:StartDeployment',
        'appconfig:StopDeployment',
        'dynamodb:DeleteItem',
        'dynamodb:PutItem',
        'dynamodb:UpdateItem',
      ]);
      for (const { action, resource } of writes) {
        expect(resource).toContain(action.startsWith('dynamodb:') ? ':table/sessions' : 'RuntimeConfigApplication');
      }
    });

    test.each([
      ['ImageResize', ['s3:GetObject', 's3:PutObject'], ['uploads/*', 'resized/*']],
      ['CopyMedia', ['s3:GetObject', 's3:PutObject'], ['resized/*', 'public/*']],
      ['DeletePublicMedia', ['s3:DeleteObject'], ['public/*']],
    ])('%s only touches its prefixes', (name, actions, prefixes) => {
      const statements = statementsOfRole(template, new RegExp(`^Functions${name}Role`)).filter((statement) =>
        actionsOf(statement).some((action) => /^s3:.*Object$/.test(action)),
      );
      expect(statements.map(({ Action }) => Action)).toEqual(actions);
      statements.forEach(({ Resource }, index) => expect(JSON.stringify(Resource)).toContain(`/${prefixes[index]}`));
    });

    test('only public media can be listed for deletion', () => {
      const [list] = statementsOfRole(template, /^FunctionsDeletePublicMediaRole/).filter(
        ({ Action }) => Action === 's3:ListBucket',
      );
      expect(list.Condition).toEqual({ StringLike: { 's3:prefix': 'public/*' } });
    });

    test('the game loop only changes alarms of target tracking', () => {
      const alarms = statementsOfRole(template, /^WorkflowsGameLoopRole/).filter((statement) =>
        actionsOf(statement).includes('cloudwatch:PutMetricAlarm'),
      );
      expect(alarms).toHaveLength(1);
      expect(actionsOf(alarms[0]).sort()).toEqual(['cloudwatch:DeleteAlarms', 'cloudwatch:PutMetricAlarm']);
      expect(JSON.stringify(alarms[0].Resource)).toContain(':alarm:TargetTracking-*');
      expect(actionsOfRole(template, /^WorkflowsGameLoopRole/)).toContain('cloudwatch:DescribeAlarms');
    });

    test('running executions can be found by their state machine outputs and names', () => {
      expect(template.findOutputs('GameLoopArn').GameLoopArn.Value).toEqual({ Ref: 'GameLoop' });
      expect(template.findOutputs('PublishTemplateArn').PublishTemplateArn.Value).toEqual({ Ref: 'PublishTemplate' });
    });

    test('the load generator only writes its results', () => {
      const statements = statementsOfRole(template, /^LoadgenTaskRole/);
      expect(statements.flatMap(actionsOf)).toEqual(['s3:PutObject']);
      expect(JSON.stringify(statements[0].Resource)).toContain('/k6/*');
    });
  });

  test.each(['AWS::ECS::Service', 'AWS::SQS::Queue', 'AWS::ElasticLoadBalancingV2::LoadBalancer'])(
    'every %s is tagged lifetime=session',
    (type) => expectTagged(template, type, { lifetime: 'session' }),
  );

  test('template snapshot', () => {
    expect(template.toJSON()).toMatchSnapshot();
  });
});

test('the integration test stack template snapshot', () => {
  expect(TEMPLATES.integ.toJSON()).toMatchSnapshot();
});

test.each(MODES)('stack tags of %s tell per-session stacks from permanent ones', (env) => {
  expect(servicesStack(env).tags.tagValues()).toMatchObject({ lifetime: 'session', project: 'quizhub' });
});
