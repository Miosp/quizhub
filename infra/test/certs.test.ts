import { HOSTED_ZONE_ID, expectTagged, templateOf } from './fixtures';

describe.each([
  ['Certs', ['origin.quizhub.ludwina.top']],
  ['CertsEdge', ['play.quizhub.ludwina.top', 'auth.quizhub.ludwina.top']],
])('%s', (stackName, domainNames) => {
  const template = templateOf(stackName);

  test('has exactly the expected certificates', () => {
    template.resourceCountIs('AWS::CertificateManager::Certificate', domainNames.length);
  });

  test.each(domainNames)('%s is retained and DNS-validated in the Foundation zone', (domainName) => {
    template.hasResource('AWS::CertificateManager::Certificate', {
      DeletionPolicy: 'Retain',
      Properties: {
        DomainName: domainName,
        ValidationMethod: 'DNS',
        DomainValidationOptions: [{ DomainName: domainName, HostedZoneId: HOSTED_ZONE_ID }],
      },
    });
  });

  test('certificates are tagged lifetime=permanent', () => {
    expectTagged(template, 'AWS::CertificateManager::Certificate', { lifetime: 'permanent' });
  });

  test('template snapshot', () => {
    expect(template.toJSON()).toMatchSnapshot();
  });
});
