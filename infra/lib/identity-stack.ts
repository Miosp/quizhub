import { CfnOutput, RemovalPolicy, Stack, StackProps, Tags } from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as targets from 'aws-cdk-lib/aws-route53-targets';
import { Construct } from 'constructs';
import { ProjectConfig } from './config';

const ADMIN_GROUP = 'admin';

export interface IdentityStackProps extends StackProps {
  readonly config: ProjectConfig;
  readonly hostedZoneId: string;
  /** Must be in us-east-1. */
  readonly authCertificateArn: string;
}

/** Permanent: host accounts. */
export class IdentityStack extends Stack {
  readonly userPool: cognito.UserPool;

  constructor(scope: Construct, id: string, props: IdentityStackProps) {
    super(scope, id, props);
    Tags.of(this).add('lifetime', 'permanent');
    const { zoneName } = props.config;
    const authDomainName = `auth.${zoneName}`;

    this.userPool = new cognito.UserPool(this, 'Hosts', {
      featurePlan: cognito.FeaturePlan.ESSENTIALS,
      selfSignUpEnabled: true,
      signInAliases: { email: true },
      signInCaseSensitive: false,
      autoVerify: { email: true },
      standardAttributes: { email: { required: true, mutable: true } },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      signInPolicy: { allowedFirstAuthFactors: { password: true, passkey: true } },
      // Passkeys are bound to this name, so changing it invalidates them all.
      passkeyRelyingPartyId: authDomainName,
      deletionProtection: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });

    const domain = this.userPool.addDomain('Domain', {
      customDomain: {
        domainName: authDomainName,
        certificate: acm.Certificate.fromCertificateArn(this, 'AuthCertificate', props.authCertificateArn),
      },
      managedLoginVersion: cognito.ManagedLoginVersion.NEWER_MANAGED_LOGIN,
    });
    domain.applyRemovalPolicy(RemovalPolicy.RETAIN);

    const adminGroup = this.userPool.addGroup('AdminGroup', { groupName: ADMIN_GROUP });
    adminGroup.applyRemovalPolicy(RemovalPolicy.RETAIN);

    const zone = route53.HostedZone.fromHostedZoneAttributes(this, 'Zone', {
      hostedZoneId: props.hostedZoneId,
      zoneName,
    });
    new route53.ARecord(this, 'AuthAlias', {
      zone,
      recordName: authDomainName,
      target: route53.RecordTarget.fromAlias(new targets.UserPoolDomainTarget(domain)),
    });

    new CfnOutput(this, 'UserPoolId', { value: this.userPool.userPoolId });
  }
}
