import { CfnOutput, Stack, StackProps, Tags } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { Construct } from 'constructs';
import { ProjectConfig } from './config';
import { NETWORK_OUTPUT } from './permanent-outputs';

const VPC_CIDR = '10.0.0.0/16';
const SUBNET_MASK = 24;

export const SUBNET_GROUP = {
  public: 'public',
  private: 'private',
  data: 'data',
} as const;

export interface NetworkStackProps extends StackProps {
  readonly config: ProjectConfig;
}

/** Permanent: VPC without NAT gateways; only the public subnets have an internet route. */
export class NetworkStack extends Stack {
  readonly vpc: ec2.Vpc;
  private readonly zones: string[];

  constructor(scope: Construct, id: string, props: NetworkStackProps) {
    super(scope, id, props);
    Tags.of(this).add('lifetime', 'permanent');
    this.zones = [...props.config.availabilityZones];

    this.vpc = new ec2.Vpc(this, 'Vpc', {
      ipAddresses: ec2.IpAddresses.cidr(VPC_CIDR),
      availabilityZones: this.zones,
      natGateways: 0,
      subnetConfiguration: [
        { name: SUBNET_GROUP.public, subnetType: ec2.SubnetType.PUBLIC, cidrMask: SUBNET_MASK },
        { name: SUBNET_GROUP.private, subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: SUBNET_MASK },
        { name: SUBNET_GROUP.data, subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: SUBNET_MASK },
      ],
      gatewayEndpoints: {
        S3: { service: ec2.GatewayVpcEndpointAwsService.S3 },
        DynamoDb: { service: ec2.GatewayVpcEndpointAwsService.DYNAMODB },
      },
    });

    new CfnOutput(this, NETWORK_OUTPUT.vpcId, { value: this.vpc.vpcId });
    const subnetOutputs = (group: string, outputName: (index: number) => string) =>
      this.vpc
        .selectSubnets({ subnetGroupName: group })
        .subnetIds.forEach((subnetId, index) => new CfnOutput(this, outputName(index), { value: subnetId }));
    subnetOutputs(SUBNET_GROUP.public, NETWORK_OUTPUT.publicSubnetId);
    subnetOutputs(SUBNET_GROUP.private, NETWORK_OUTPUT.privateSubnetId);
  }

  /** The base implementation looks the zones up in AWS during synthesis. */
  get availabilityZones(): string[] {
    return this.zones;
  }
}
