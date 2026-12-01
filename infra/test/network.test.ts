import { expectTagged, templateOf } from './fixtures';

const template = templateOf('Network');
const SUBNET_NAME_TAG = 'aws-cdk:subnet-name';
const AVAILABILITY_ZONES = ['eu-central-1a', 'eu-central-1b', 'eu-central-1c'];

const subnetsOf = (name: string) =>
  Object.entries(template.findResources('AWS::EC2::Subnet')).filter(([, subnet]) =>
    subnet.Properties.Tags.some((tag: any) => tag.Key === SUBNET_NAME_TAG && tag.Value === name),
  );

const internetRouteTables = () =>
  Object.values(template.findResources('AWS::EC2::Route'))
    .filter((route) => route.Properties.DestinationCidrBlock === '0.0.0.0/0')
    .map((route) => route.Properties.RouteTableId.Ref);

const routeTablesOf = (name: string) => {
  const subnetIds = subnetsOf(name).map(([id]) => id);
  return Object.values(template.findResources('AWS::EC2::SubnetRouteTableAssociation'))
    .filter((association) => subnetIds.includes(association.Properties.SubnetId.Ref))
    .map((association) => association.Properties.RouteTableId.Ref);
};

test('VPC is a /16 with an attached internet gateway', () => {
  template.hasResourceProperties('AWS::EC2::VPC', { CidrBlock: '10.0.0.0/16' });
  template.resourceCountIs('AWS::EC2::VPCGatewayAttachment', 1);
});

test.each(['public', 'private', 'data'])('one %s subnet in each zone', (name) => {
  expect(subnetsOf(name).map(([, subnet]) => subnet.Properties.AvailabilityZone).sort()).toEqual(AVAILABILITY_ZONES);
});

test('only the public subnets have an internet route', () => {
  expect(internetRouteTables().sort()).toEqual(routeTablesOf('public').sort());
  expect(internetRouteTables()).toHaveLength(AVAILABILITY_ZONES.length);
});

test('there are no NAT gateways and only S3 and DynamoDB gateway endpoints', () => {
  template.resourceCountIs('AWS::EC2::NatGateway', 0);
  const endpoints = Object.values(template.findResources('AWS::EC2::VPCEndpoint'));
  expect(endpoints.map(({ Properties }) => Properties.VpcEndpointType)).toEqual(['Gateway', 'Gateway']);
  expect(endpoints.map(({ Properties }) => JSON.stringify(Properties.ServiceName)).sort()).toEqual([
    expect.stringContaining('.dynamodb'),
    expect.stringContaining('.s3'),
  ]);
});

test.each(['AWS::EC2::VPC', 'AWS::EC2::Subnet'])('every %s is tagged lifetime=permanent', (type) => {
  expectTagged(template, type, { lifetime: 'permanent' });
});

test('subnet IDs are available to the per-session stacks', () => {
  const outputs = Object.keys(template.findOutputs('*'));
  expect(outputs).toEqual(
    expect.arrayContaining(['VpcId', ...[1, 2, 3].flatMap((n) => [`PublicSubnet${n}Id`, `PrivateSubnet${n}Id`])]),
  );
});

test('template snapshot', () => {
  expect(template.toJSON()).toMatchSnapshot();
});
