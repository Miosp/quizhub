import { CfnOutput, RemovalPolicy, Stack, StackProps, Tags } from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as route53 from 'aws-cdk-lib/aws-route53';
import { Construct } from 'constructs';
import { ProjectConfig } from './config';

export interface CertsStackProps extends StackProps {
  readonly config: ProjectConfig;
  readonly hostedZoneId: string;
}

/** Permanent: certificate of the load balancer. */
export class CertsStack extends Stack {
  constructor(scope: Construct, id: string, props: CertsStackProps) {
    super(scope, id, props);
    Tags.of(this).add('lifetime', 'permanent');
    const { zoneName } = props.config;

    const zone = route53.HostedZone.fromHostedZoneAttributes(this, 'Zone', {
      hostedZoneId: props.hostedZoneId,
      zoneName,
    });

    const origin = new acm.Certificate(this, 'Origin', {
      domainName: `origin.${zoneName}`,
      validation: acm.CertificateValidation.fromDns(zone),
    });
    origin.applyRemovalPolicy(RemovalPolicy.RETAIN);

    new CfnOutput(this, 'OriginCertificateArn', { value: origin.certificateArn });
  }
}
