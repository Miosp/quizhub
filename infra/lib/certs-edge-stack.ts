import { CfnOutput, RemovalPolicy, Stack, StackProps, Tags } from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as route53 from 'aws-cdk-lib/aws-route53';
import { Construct } from 'constructs';
import { ProjectConfig } from './config';

export interface CertsEdgeStackProps extends StackProps {
  readonly config: ProjectConfig;
  readonly hostedZoneId: string;
}

/** Permanent, us-east-1: certificates of CloudFront and the Cognito custom domain. */
export class CertsEdgeStack extends Stack {
  constructor(scope: Construct, id: string, props: CertsEdgeStackProps) {
    super(scope, id, props);
    Tags.of(this).add('lifetime', 'permanent');
    const { zoneName } = props.config;

    const zone = route53.HostedZone.fromHostedZoneAttributes(this, 'Zone', {
      hostedZoneId: props.hostedZoneId,
      zoneName,
    });

    const certificate = (constructId: string, subdomain: string) => {
      const cert = new acm.Certificate(this, constructId, {
        domainName: `${subdomain}.${zoneName}`,
        validation: acm.CertificateValidation.fromDns(zone),
      });
      cert.applyRemovalPolicy(RemovalPolicy.RETAIN);
      new CfnOutput(this, `${constructId}CertificateArn`, { value: cert.certificateArn });
    };

    certificate('Play', 'play');
    certificate('Auth', 'auth');
  }
}
