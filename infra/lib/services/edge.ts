import { Annotations, Duration } from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as targets from 'aws-cdk-lib/aws-route53-targets';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';
import { MEDIA_PREFIX } from '../data-names';

const IMMUTABLE_ASSETS = '_app/immutable/*';
const ORIGIN_READ_TIMEOUT = Duration.seconds(30);
const ORIGIN_KEEPALIVE = Duration.seconds(5);

export interface EdgeProps {
  readonly zoneName: string;
  readonly hostedZoneId: string;
  /** Must be in us-east-1. */
  readonly playCertificateArn: string;
  readonly alb: elbv2.IApplicationLoadBalancer;
  readonly mediaBucket: s3.IBucket;
}

/** CloudFront in front of the internal load balancer, and the DNS records of both. */
export class Edge extends Construct {
  readonly distribution: cloudfront.Distribution;

  constructor(scope: Construct, id: string, props: EdgeProps) {
    super(scope, id);
    const playDomain = `play.${props.zoneName}`;
    const originDomain = `origin.${props.zoneName}`;

    const web = origins.VpcOrigin.withApplicationLoadBalancer(props.alb, {
      domainName: originDomain,
      protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY,
      originSslProtocols: [cloudfront.OriginSslPolicy.TLS_V1_2],
      readTimeout: ORIGIN_READ_TIMEOUT,
      keepaliveTimeout: ORIGIN_KEEPALIVE,
    });
    const media = origins.S3BucketOrigin.withOriginAccessControl(props.mediaBucket);

    const staticContent = {
      cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      responseHeadersPolicy: cloudfront.ResponseHeadersPolicy.SECURITY_HEADERS,
    };

    this.distribution = new cloudfront.Distribution(this, 'Distribution', {
      comment: 'QuizHub',
      domainNames: [playDomain],
      certificate: acm.Certificate.fromCertificateArn(this, 'Certificate', props.playCertificateArn),
      minimumProtocolVersion: cloudfront.SecurityPolicyProtocol.TLS_V1_2_2021,
      httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
      defaultBehavior: {
        origin: web,
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        // The viewer's Host header would not match the certificate of the load balancer.
        originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
        responseHeadersPolicy: cloudfront.ResponseHeadersPolicy.SECURITY_HEADERS,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
        cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
      },
      additionalBehaviors: {
        [IMMUTABLE_ASSETS]: { ...staticContent, origin: web },
        [`${MEDIA_PREFIX.public}*`]: { ...staticContent, origin: media },
      },
    });
    // The permanent bucket already trusts the distributions of this account.
    Annotations.of(this).acknowledgeWarning('@aws-cdk/aws-cloudfront-origins:updateImportedBucketPolicyOac');

    const zone = route53.HostedZone.fromHostedZoneAttributes(this, 'Zone', {
      hostedZoneId: props.hostedZoneId,
      zoneName: props.zoneName,
    });
    const playTarget = route53.RecordTarget.fromAlias(new targets.CloudFrontTarget(this.distribution));
    new route53.ARecord(this, 'PlayIpv4', { zone, recordName: playDomain, target: playTarget });
    new route53.AaaaRecord(this, 'PlayIpv6', { zone, recordName: playDomain, target: playTarget });
    new route53.ARecord(this, 'Origin', {
      zone,
      recordName: originDomain,
      target: route53.RecordTarget.fromAlias(new targets.LoadBalancerTarget(props.alb)),
    });
  }
}
