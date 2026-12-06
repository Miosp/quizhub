import { App, Stack } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { context as featureFlags } from '../cdk.json';
import { CONFIG } from '../lib/config';
import { addPermanentStacks } from '../lib/permanent-stacks';
import { ALL_DEPLOYED, AUTH_CERTIFICATE_ARN, HOSTED_ZONE_ID, expectTagged, templateOf } from './fixtures';

const template = templateOf('Identity');
const AUTH_DOMAIN = 'auth.quizhub.ludwina.top';
const PLAY_DOMAIN = 'play.quizhub.ludwina.top';

test('user pool is protected and on the Essentials plan', () => {
  template.hasResource('AWS::Cognito::UserPool', {
    DeletionPolicy: 'Retain',
    UpdateReplacePolicy: 'Retain',
    Properties: { UserPoolTier: 'ESSENTIALS', DeletionProtection: 'ACTIVE' },
  });
});

test('hosts sign up themselves with a verified email address', () => {
  template.hasResourceProperties('AWS::Cognito::UserPool', {
    AdminCreateUserConfig: { AllowAdminCreateUserOnly: false },
    UsernameAttributes: ['email'],
    AutoVerifiedAttributes: ['email'],
  });
});

test('sign-in uses a password or a passkey bound to the custom domain', () => {
  template.hasResourceProperties('AWS::Cognito::UserPool', {
    Policies: { SignInPolicy: { AllowedFirstAuthFactors: ['PASSWORD', 'WEB_AUTHN'] } },
    WebAuthnRelyingPartyID: AUTH_DOMAIN,
  });
});

test('the pool can be created without passkeys before its domain exists', () => {
  const app = new App({ context: featureFlags });
  addPermanentStacks(app, { ...CONFIG, deployed: ALL_DEPLOYED, passkeys: false });
  Template.fromStack(app.node.findChild('Identity') as Stack).hasResourceProperties('AWS::Cognito::UserPool', {
    Policies: { SignInPolicy: { AllowedFirstAuthFactors: ['PASSWORD'] } },
    WebAuthnRelyingPartyID: Match.absent(),
  });
});

describe('email', () => {
  const identityWith = (mailFromOwnDomain: boolean) => {
    const app = new App({ context: featureFlags });
    addPermanentStacks(app, { ...CONFIG, deployed: ALL_DEPLOYED, mailFromOwnDomain });
    return Template.fromStack(app.node.findChild('Identity') as Stack);
  };

  test('the domain is an SES identity signed with DKIM and its own MAIL FROM domain', () => {
    template.hasResourceProperties('AWS::SES::EmailIdentity', {
      EmailIdentity: 'quizhub.ludwina.top',
      MailFromAttributes: { MailFromDomain: 'mail.quizhub.ludwina.top' },
    });
    const cnames = template.findResources('AWS::Route53::RecordSet', { Properties: { Type: 'CNAME' } });
    expect(Object.keys(cnames).length).toBeGreaterThanOrEqual(3);
    template.hasResourceProperties('AWS::Route53::RecordSet', { Name: 'mail.quizhub.ludwina.top.', Type: 'MX' });
    template.hasResourceProperties('AWS::Route53::RecordSet', {
      Name: '_dmarc.quizhub.ludwina.top.',
      Type: 'TXT',
      ResourceRecords: [Match.stringLikeRegexp('v=DMARC1')],
    });
  });

  test('the verification message names QuizHub and contains the code', () => {
    template.hasResourceProperties('AWS::Cognito::UserPool', {
      VerificationMessageTemplate: {
        DefaultEmailOption: 'CONFIRM_WITH_CODE',
        EmailSubject: Match.stringLikeRegexp('QuizHub'),
        EmailMessage: Match.stringLikeRegexp('\\{####\\}'),
      },
    });
  });

  test('Cognito sends from its own address until SES may send to anyone', () => {
    identityWith(false).hasResourceProperties('AWS::Cognito::UserPool', {
      EmailConfiguration: { EmailSendingAccount: 'COGNITO_DEFAULT' },
    });
  });

  test('with SES production access, mail comes from the project domain', () => {
    identityWith(true).hasResourceProperties('AWS::Cognito::UserPool', {
      EmailConfiguration: {
        EmailSendingAccount: 'DEVELOPER',
        From: 'QuizHub <no-reply@quizhub.ludwina.top>',
        SourceArn: Match.stringLikeRegexp('identity/quizhub.ludwina.top'),
      },
    });
  });
});

test('custom domain uses Managed Login v2 and the edge certificate', () => {
  template.hasResource('AWS::Cognito::UserPoolDomain', {
    DeletionPolicy: 'Retain',
    Properties: {
      Domain: AUTH_DOMAIN,
      ManagedLoginVersion: 2,
      CustomDomainConfig: { CertificateArn: AUTH_CERTIFICATE_ARN },
    },
  });
  template.hasResourceProperties('AWS::Route53::RecordSet', {
    Name: `${AUTH_DOMAIN}.`,
    Type: 'A',
    HostedZoneId: HOSTED_ZONE_ID,
  });
});

test('there is an admin group', () => {
  template.hasResourceProperties('AWS::Cognito::UserPoolGroup', { GroupName: 'admin' });
});

test('the only app client is public and uses the authorization code grant', () => {
  template.resourceCountIs('AWS::Cognito::UserPoolClient', 1);
  template.hasResource('AWS::Cognito::UserPoolClient', {
    DeletionPolicy: 'Retain',
    Properties: {
      GenerateSecret: false,
      AllowedOAuthFlowsUserPoolClient: true,
      AllowedOAuthFlows: ['code'],
      AllowedOAuthScopes: ['openid', 'email'],
      CallbackURLs: [`https://${PLAY_DOMAIN}/auth/callback`, 'http://localhost:5173/auth/callback'],
      LogoutURLs: [`https://${PLAY_DOMAIN}/`, 'http://localhost:5173/'],
      ExplicitAuthFlows: ['ALLOW_USER_AUTH', 'ALLOW_REFRESH_TOKEN_AUTH'],
      PreventUserExistenceErrors: 'ENABLED',
      EnableTokenRevocation: true,
    },
  });
});

test('the client has a Managed Login style', () => {
  const [clientId] = Object.keys(template.findResources('AWS::Cognito::UserPoolClient'));
  template.hasResourceProperties('AWS::Cognito::ManagedLoginBranding', {
    ClientId: { Ref: clientId },
    UseCognitoProvidedValues: true,
  });
});

test('user pool is tagged lifetime=permanent', () => {
  expectTagged(template, 'AWS::Cognito::UserPool', { lifetime: 'permanent' }, 'UserPoolTags');
});

test('template snapshot', () => {
  expect(template.toJSON()).toMatchSnapshot();
});
