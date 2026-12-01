import { Duration } from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import { Construct } from 'constructs';

export const HTTPS_PORT = 443;
const DEREGISTRATION_DELAY = Duration.seconds(30);
const HEALTH_CHECK_INTERVAL = Duration.seconds(10);
const HEALTH_CHECK_TIMEOUT = Duration.seconds(5);
const HEALTH_CHECK_THRESHOLD = 2;
/** Longer than the keep-alive of the CloudFront connections, so that CloudFront closes them first. */
const IDLE_TIMEOUT = Duration.seconds(60);

export interface LoadBalancerProps {
  readonly vpc: ec2.IVpc;
  readonly certificateArn: string;
  readonly cloudfrontPrefixListId: string;
}

/** Internal load balancer in the private subnets, reachable for CloudFront and the load generator. */
export class LoadBalancer extends Construct {
  readonly alb: elbv2.ApplicationLoadBalancer;
  private readonly listener: elbv2.ApplicationListener;

  constructor(scope: Construct, id: string, props: LoadBalancerProps) {
    super(scope, id);

    this.alb = new elbv2.ApplicationLoadBalancer(this, 'Alb', {
      vpc: props.vpc,
      internetFacing: false,
      vpcSubnets: { subnets: props.vpc.isolatedSubnets },
      dropInvalidHeaderFields: true,
      idleTimeout: IDLE_TIMEOUT,
    });
    // Only VPC origins of this account can route to the private addresses of the load balancer.
    this.alb.connections.allowFrom(
      ec2.Peer.prefixList(props.cloudfrontPrefixListId),
      ec2.Port.tcp(HTTPS_PORT),
      'CloudFront VPC origin',
    );
    this.listener = this.alb.addListener('Https', {
      port: HTTPS_PORT,
      protocol: elbv2.ApplicationProtocol.HTTPS,
      certificates: [acm.Certificate.fromCertificateArn(this, 'Certificate', props.certificateArn)],
      sslPolicy: elbv2.SslPolicy.TLS13_12_RES_PQ,
      open: false,
    });
  }

  addService(service: ecs.FargateService, port: number) {
    return this.listener.addTargets('Web', {
      port,
      protocol: elbv2.ApplicationProtocol.HTTP,
      targets: [service],
      deregistrationDelay: DEREGISTRATION_DELAY,
      healthCheck: {
        path: '/health',
        interval: HEALTH_CHECK_INTERVAL,
        timeout: HEALTH_CHECK_TIMEOUT,
        healthyThresholdCount: HEALTH_CHECK_THRESHOLD,
        unhealthyThresholdCount: HEALTH_CHECK_THRESHOLD,
      },
    });
  }
}
