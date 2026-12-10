import { ArnFormat, RemovalPolicy, Stack } from 'aws-cdk-lib';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import { Construct } from 'constructs';
import { EnvironmentSettings } from '../environments';
import { Functions } from '../functions';
import { Messaging } from '../messaging';
import { GAME_LOOP_ID, PUBLISH_TEMPLATE_ID, PLAY_SERVICE_NAMES } from '../names';
import { PermanentResources } from '../permanent-resources';
import { gameLoopDefinition } from './game-loop';
import { publishTemplateDefinition } from './publish-template';

export interface WorkflowsProps {
  readonly settings: EnvironmentSettings;
  readonly permanent: PermanentResources;
  readonly cluster: ecs.ICluster;
  readonly messaging: Messaging;
  readonly functions: Functions;
  readonly webTargetGroupArn: string;
}

export class Workflows extends Construct {
  readonly gameLoop: sfn.StateMachine;
  readonly publishTemplate: sfn.StateMachine;

  constructor(scope: Construct, id: string, props: WorkflowsProps) {
    super(scope, id);
    const { settings, permanent, cluster, messaging, functions } = props;
    const stack = Stack.of(this);

    this.gameLoop = this.stateMachine(GAME_LOOP_ID, gameLoopDefinition({
      gameTableName: permanent.gameTable.tableName,
      eventBusName: messaging.bus.eventBusName,
      scoreRoundArn: functions.scoreRound.functionArn,
      clusterName: cluster.clusterName,
      serviceNames: PLAY_SERVICE_NAMES,
      minTasks: settings.playMinTasks,
      gameMinTasks: settings.gameMinTasks,
      webTargetGroupArn: props.webTargetGroupArn,
    }));
    this.allow(this.gameLoop, ['dynamodb:UpdateItem'], [permanent.gameTable.tableArn]);
    // Application Auto Scaling changes the service on behalf of the caller.
    this.allow(
      this.gameLoop,
      ['ecs:DescribeServices', 'ecs:UpdateService'],
      [stack.formatArn({ service: 'ecs', resource: 'service', resourceName: `${cluster.clusterName}/*` })],
    );
    this.allow(
      this.gameLoop,
      ['application-autoscaling:RegisterScalableTarget'],
      [stack.formatArn({ service: 'application-autoscaling', resource: 'scalable-target', resourceName: '*' })],
    );
    // It validates these permissions, because it manages the alarms of the scaling policies.
    this.allow(
      this.gameLoop,
      ['cloudwatch:DeleteAlarms', 'cloudwatch:PutMetricAlarm'],
      [
        stack.formatArn({
          service: 'cloudwatch',
          resource: 'alarm',
          resourceName: 'TargetTracking-*',
          arnFormat: ArnFormat.COLON_RESOURCE_NAME,
        }),
      ],
    );
    this.allow(this.gameLoop, ['cloudwatch:DescribeAlarms'], ['*']);
    // Load balancer descriptions cannot be limited to a resource.
    this.allow(this.gameLoop, ['elasticloadbalancing:DescribeTargetHealth'], ['*']);
    // By name prefix, because the state machine itself depends on this policy.
    this.allow(
      this.gameLoop,
      ['states:ListExecutions'],
      [
        stack.formatArn({
          service: 'states',
          resource: 'stateMachine',
          resourceName: `${GAME_LOOP_ID}-*`,
          arnFormat: ArnFormat.COLON_RESOURCE_NAME,
        }),
      ],
    );
    this.allow(this.gameLoop, ['events:PutEvents'], [messaging.bus.eventBusArn]);
    this.allow(this.gameLoop, ['lambda:InvokeFunction'], [functions.scoreRound.functionArn]);

    this.publishTemplate = this.stateMachine(PUBLISH_TEMPLATE_ID, publishTemplateDefinition({
      eventBusName: messaging.bus.eventBusName,
      libraryQueueUrl: messaging.libraryCommands.queueUrl,
      textCheckArn: functions.textCheck.functionArn,
      imageCheckArn: functions.imageCheck.functionArn,
      copyMediaArn: functions.copyMedia.functionArn,
      deletePublicMediaArn: functions.deletePublicMedia.functionArn,
    }));
    this.allow(this.publishTemplate, ['events:PutEvents'], [messaging.bus.eventBusArn]);
    this.allow(this.publishTemplate, ['sqs:SendMessage'], [messaging.libraryCommands.queueArn]);
    this.allow(
      this.publishTemplate,
      ['lambda:InvokeFunction'],
      [functions.textCheck, functions.imageCheck, functions.copyMedia, functions.deletePublicMedia].map(
        ({ functionArn }) => functionArn,
      ),
    );

    new events.Rule(this, 'GameStarted', {
      eventBus: messaging.bus,
      eventPattern: { source: ['quizhub.game'], detailType: ['GameStarted'] },
      targets: [new targets.SfnStateMachine(this.gameLoop, { deadLetterQueue: messaging.eventDeadLetters })],
    });
  }

  private stateMachine(id: string, definition: object) {
    const stateMachine = new sfn.StateMachine(this, id, {
      definitionBody: sfn.DefinitionBody.fromString(Stack.of(this).toJsonString(definition)),
      stateMachineType: sfn.StateMachineType.STANDARD,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    // The name is generated from the logical ID, and policies refer to it as a prefix.
    (stateMachine.node.defaultChild as sfn.CfnStateMachine).overrideLogicalId(id);
    return stateMachine;
  }

  private allow(stateMachine: sfn.StateMachine, actions: string[], resources: string[]) {
    stateMachine.addToRolePolicy(new iam.PolicyStatement({ actions, resources }));
  }
}
