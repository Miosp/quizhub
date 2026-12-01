import { Fn } from 'aws-cdk-lib';

/**
 * Outputs read by the per-session stacks. They are explicit, because the references CDK generates
 * would only exist while a per-session stack is part of the app.
 */
export const NETWORK_OUTPUT = {
  vpcId: 'VpcId',
  publicSubnetId: (index: number) => `PublicSubnet${index + 1}Id`,
  privateSubnetId: (index: number) => `PrivateSubnet${index + 1}Id`,
} as const;

export const DATA_OUTPUT = {
  auroraSecurityGroupId: 'AuroraSecurityGroupId',
  auroraEndpoint: 'AuroraEndpoint',
  auroraResourceId: 'AuroraResourceId',
  auroraMasterSecretArn: 'AuroraMasterSecretArn',
  mediaBucketName: 'MediaBucketName',
} as const;

export const IDENTITY_OUTPUT = {
  userPoolId: 'UserPoolId',
  webClientId: 'WebClientId',
} as const;

export const FOUNDATION_OUTPUT = {
  resultsBucketName: 'ResultsBucketName',
} as const;

type PermanentStackName = 'Foundation' | 'Network' | 'Data' | 'Identity';

/** Value of an output of a deployed stack. The stacks stay independent for CDK. */
export const permanentOutput = (stackName: PermanentStackName, outputName: string) =>
  Fn.getStackOutput(stackName, outputName);
