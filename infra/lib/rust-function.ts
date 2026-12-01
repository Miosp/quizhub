import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { Duration, RemovalPolicy, Stack } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';
import { blockDeployment } from './deploy-blocker';

/** Output of `cargo` in CI: `<name>/bootstrap` per function. */
export const DEFAULT_LAMBDA_ARTIFACTS = path.join(__dirname, '../../services/target/lambda');
const PLACEHOLDER = path.join(__dirname, 'lambda-placeholder');
const BOOTSTRAP = 'bootstrap';
const MEMORY_MIB = 256;
const TIMEOUT = Duration.seconds(30);

export interface RustFunctionProps {
  readonly name: string;
  readonly artifactsDir: string;
  readonly environment?: Record<string, string>;
  readonly memorySize?: number;
  readonly timeout?: Duration;
  /** Receives events whose asynchronous processing failed. */
  readonly deadLetterQueue?: sqs.IQueue;
}

/** Prebuilt Rust Lambda. Without its binary the stack can be synthesized but not deployed. */
export class RustFunction extends lambda.Function {
  constructor(scope: Construct, id: string, props: RustFunctionProps) {
    const artifact = path.join(props.artifactsDir, props.name);
    const built = existsSync(path.join(artifact, BOOTSTRAP));

    const logGroup = new logs.LogGroup(scope, `${id}Logs`, {
      retention: logs.RetentionDays.ONE_WEEK,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    // Not the managed basic role: it could recreate a deleted log group without retention.
    const role = new iam.Role(scope, `${id}Role`, { assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com') });
    logGroup.grantWrite(role);

    super(scope, id, {
      runtime: lambda.Runtime.PROVIDED_AL2023,
      architecture: lambda.Architecture.ARM_64,
      handler: BOOTSTRAP,
      code: lambda.Code.fromAsset(built ? artifact : PLACEHOLDER),
      environment: props.environment,
      memorySize: props.memorySize ?? MEMORY_MIB,
      timeout: props.timeout ?? TIMEOUT,
      deadLetterQueue: props.deadLetterQueue,
      logGroup,
      role,
    });

    if (!built) {
      blockDeployment(Stack.of(this), 'MissingLambdaBinaries', 'Build the Lambda binaries into services/target/lambda.');
    }
  }
}
