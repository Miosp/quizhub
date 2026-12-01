import { CfnParameter, Stack } from 'aws-cdk-lib';

/**
 * Makes every deployment of the stack fail before it starts, while synthesis and destruction keep
 * working: the CDK CLI refuses to deploy a template with a parameter that has no value.
 */
export const blockDeployment = (stack: Stack, id: string, reason: string) => {
  const parameterId = `DeployBlocked${id}`;
  if (stack.node.tryFindChild(parameterId)) return;
  new CfnParameter(stack, parameterId, { description: reason, allowedPattern: 'a^' });
};
