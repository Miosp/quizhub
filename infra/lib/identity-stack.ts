import { CfnOutput, Duration, RemovalPolicy, Stack, StackProps, Tags } from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as ses from 'aws-cdk-lib/aws-ses';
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
const SENDER_NAME = 'QuizHub';
const SENDER_LOCAL_PART = 'no-reply';
const MAIL_FROM_SUBDOMAIN = 'mail';
/** Reports nothing and rejects nothing; it tells receivers that the domain is managed. */
const DMARC_POLICY = 'v=DMARC1; p=none;';
const VERIFICATION_SUBJECT = 'Your QuizHub verification code';
// Cognito also sends this message for a password reset, so it does not say what the code is for.
const VERIFICATION_MESSAGE = [
  'Hello,',
  'your QuizHub verification code is <strong>{####}</strong>.',
  'Enter it on the page that asked for it. If you did not ask for a code, you can ignore this message.',
  'QuizHub',
].join('<br><br>');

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
    const { zoneName, passkeys, mailFromOwnDomain } = props.config;
    const authDomainName = `auth.${zoneName}`;

    const zone = route53.PublicHostedZone.fromPublicHostedZoneAttributes(this, 'Zone', {
      hostedZoneId: props.hostedZoneId,
      zoneName,
    });
    const mailIdentity = new ses.EmailIdentity(this, 'MailIdentity', {
      identity: ses.Identity.publicHostedZone(zone),
      mailFromDomain: `${MAIL_FROM_SUBDOMAIN}.${zoneName}`,
    });
    new route53.TxtRecord(this, 'Dmarc', { zone, recordName: `_dmarc.${zoneName}`, values: [DMARC_POLICY] });

    this.userPool = new cognito.UserPool(this, 'Hosts', {
      featurePlan: cognito.FeaturePlan.ESSENTIALS,
      selfSignUpEnabled: true,
      signInAliases: { email: true },
      signInCaseSensitive: false,
      autoVerify: { email: true },
      standardAttributes: { email: { required: true, mutable: true } },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      email: mailFromOwnDomain
        ? cognito.UserPoolEmail.withSES({
            fromEmail: `${SENDER_LOCAL_PART}@${zoneName}`,
            fromName: SENDER_NAME,
            sesRegion: this.region,
            sesVerifiedDomain: zoneName,
          })
        : cognito.UserPoolEmail.withCognito(),
      userVerification: {
        emailStyle: cognito.VerificationEmailStyle.CODE,
        emailSubject: VERIFICATION_SUBJECT,
        emailBody: VERIFICATION_MESSAGE,
      },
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

    if (mailFromOwnDomain) this.userPool.node.addDependency(mailIdentity);
    new route53.ARecord(this, 'AuthAlias', {
      zone,
      recordName: authDomainName,
      target: route53.RecordTarget.fromAlias(new targets.UserPoolDomainTarget(domain)),
    });

    new CfnOutput(this, IDENTITY_OUTPUT.userPoolId, { value: this.userPool.userPoolId });
    new CfnOutput(this, IDENTITY_OUTPUT.webClientId, { value: webClient.userPoolClientId });
  }
}
