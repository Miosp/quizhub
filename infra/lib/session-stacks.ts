import { App } from 'aws-cdk-lib';
import { ProjectConfig } from './config';
import { ENVIRONMENT_NAMES, ENVIRONMENTS, isEnvironmentName } from './services/environments';
import { SERVICES_STACK_PREFIX } from './services/names';
import { ServicesStack } from './services/services-stack';

export interface SessionOptions {
  readonly lambdaArtifactsDir?: string;
}

/** Adds the stack of the environment in the context `env`, if any. Context `imageTag` selects the images. */
export function addServicesStack(app: App, config: ProjectConfig, options: SessionOptions = {}) {
  const environment: unknown = app.node.tryGetContext('env');
  if (environment === undefined) return undefined;
  if (!isEnvironmentName(environment)) {
    throw new Error(`context "env" must be one of ${ENVIRONMENT_NAMES.join(', ')}`);
  }
  const { hostedZoneId, originCertificateArn, playCertificateArn } = config.deployed;
  if (!hostedZoneId || !originCertificateArn || !playCertificateArn) {
    throw new Error('the hosted zone and certificates must be recorded in the configuration first');
  }
  return new ServicesStack(app, `${SERVICES_STACK_PREFIX}${environment}`, {
    env: { account: config.account, region: config.region },
    config,
    settings: ENVIRONMENTS[environment],
    hostedZoneId,
    originCertificateArn,
    playCertificateArn,
    imageTag: app.node.tryGetContext('imageTag') || undefined,
    ...options,
  });
}
