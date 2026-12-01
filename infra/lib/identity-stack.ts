import { CfnOutput, Duration, RemovalPolicy, Stack, StackProps, Tags } from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as targets from 'aws-cdk-lib/aws-route53-targets';
import { Construct } from 'constructs';
import { ProjectConfig } from './config';
import { IDENTITY_OUTPUT } from './permanent-outputs';

const ADMIN_GROUP = 'admin';
const LOCAL_WEB_ORIGIN = 'http://localhost:5173';
const CALLBACK_PATH = '/auth/callback';
const SIGNED_OUT_PATH = '/';
const ACCESS_TOKEN_VALIDITY = Duration.hours(1);
const REFRESH_TOKEN_VALIDITY = Duration.days(7);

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
    const { zoneName, passkeys } = props.config;
    const authDomainName = `auth.${zoneName}`;

    this.userPool = new cognito.UserPool(this, 'Hosts', {
      featurePlan: cognito.FeaturePlan.ESSENTIALS,
      selfSignUpEnabled: true,
      signInAliases: { email: true },
      signInCaseSensitive: false,
      autoVerify: { email: true },
      standardAttributes: { email: { required: true, mutable: true } },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      signInPolicy: { allowedFirstAuthFactors: { password: true, passkey: passkeys } },
      // Passkeys are bound to this name, so changing it invalidates them all.
      passkeyRelyingPartyId: passkeys ? authDomainName : undefined,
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

    const webOrigins = [`https://play.${zoneName}`, LOCAL_WEB_ORIGIN];
    const webClient = this.userPool.addClient('WebClient', {
      generateSecret: false,
      authFlows: { user: true },
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [cognito.OAuthScope.OPENID, cognito.OAuthScope.EMAIL],
        callbackUrls: webOrigins.map((origin) => `${origin}${CALLBACK_PATH}`),
        logoutUrls: webOrigins.map((origin) => `${origin}${SIGNED_OUT_PATH}`),
      },
      supportedIdentityProviders: [cognito.UserPoolClientIdentityProvider.COGNITO],
      preventUserExistenceErrors: true,
      enableTokenRevocation: true,
      accessTokenValidity: ACCESS_TOKEN_VALIDITY,
      idTokenValidity: ACCESS_TOKEN_VALIDITY,
      refreshTokenValidity: REFRESH_TOKEN_VALIDITY,
    });
    webClient.applyRemovalPolicy(RemovalPolicy.RETAIN);
    // Without a branding style the new Managed Login shows an error page for the client.
    const branding = new cognito.CfnManagedLoginBranding(this, 'Branding', {
      userPoolId: this.userPool.userPoolId,
      clientId: webClient.userPoolClientId,
      useCognitoProvidedValues: true,
    });
    branding.applyRemovalPolicy(RemovalPolicy.RETAIN);

    const zone = route53.HostedZone.fromHostedZoneAttributes(this, 'Zone', {
      hostedZoneId: props.hostedZoneId,
      zoneName,
    });
    new route53.ARecord(this, 'AuthAlias', {
      zone,
      recordName: authDomainName,
      target: route53.RecordTarget.fromAlias(new targets.UserPoolDomainTarget(domain)),
    });

    new CfnOutput(this, IDENTITY_OUTPUT.userPoolId, { value: this.userPool.userPoolId });
    new CfnOutput(this, IDENTITY_OUTPUT.webClientId, { value: webClient.userPoolClientId });
  }
}
