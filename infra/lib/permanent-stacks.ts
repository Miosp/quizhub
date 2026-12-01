import { App } from 'aws-cdk-lib';
import { CertsEdgeStack } from './certs-edge-stack';
import { CertsStack } from './certs-stack';
import { ProjectConfig } from './config';
import { DataProtectionStack } from './data-protection-stack';
import { DataStack } from './data-stack';
import { FoundationStack } from './foundation-stack';
import { IdentityStack } from './identity-stack';
import { NetworkStack } from './network-stack';
import { DEFAULT_LAMBDA_ARTIFACTS } from './rust-function';

export function addPermanentStacks(app: App, config: ProjectConfig) {
  const env = { account: config.account, region: config.region };
  const edgeEnv = { account: config.account, region: config.edgeRegion };
  const { hostedZoneId, authCertificateArn } = config.deployed;

  new FoundationStack(app, 'Foundation', { env, config });

  const network = new NetworkStack(app, 'Network', { env, config });
  const data = new DataStack(app, 'Data', { env, config, vpc: network.vpc });
  new DataProtectionStack(app, 'DataProtection', {
    env,
    auroraSubnetGroup: data.auroraSubnetGroup,
    restoreValidator: config.restoreValidator ? { artifactsDir: DEFAULT_LAMBDA_ARTIFACTS } : undefined,
  });

  if (!hostedZoneId) return;
  new CertsStack(app, 'Certs', { env, config, hostedZoneId });
  new CertsEdgeStack(app, 'CertsEdge', { env: edgeEnv, config, hostedZoneId });

  if (!authCertificateArn) return;
  new IdentityStack(app, 'Identity', { env, config, hostedZoneId, authCertificateArn });
}
