import { AUTH_CERTIFICATE_ARN, HOSTED_ZONE_ID, expectTagged, templateOf } from './fixtures';

const template = templateOf('Identity');
const AUTH_DOMAIN = 'auth.quizhub.ludwina.top';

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

test('there is an admin group and no app client', () => {
  template.hasResourceProperties('AWS::Cognito::UserPoolGroup', { GroupName: 'admin' });
  template.resourceCountIs('AWS::Cognito::UserPoolClient', 0);
});

test('user pool is tagged lifetime=permanent', () => {
  expectTagged(template, 'AWS::Cognito::UserPool', { lifetime: 'permanent' }, 'UserPoolTags');
});

test('template snapshot', () => {
  expect(template.toJSON()).toMatchSnapshot();
});
