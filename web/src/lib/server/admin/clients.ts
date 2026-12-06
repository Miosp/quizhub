import { AppConfigClient } from '@aws-sdk/client-appconfig';
import { ApplicationAutoScalingClient } from '@aws-sdk/client-application-auto-scaling';
import { BackupClient } from '@aws-sdk/client-backup';
import { CloudWatchClient } from '@aws-sdk/client-cloudwatch';
import { ECSClient } from '@aws-sdk/client-ecs';
import { ElasticLoadBalancingV2Client } from '@aws-sdk/client-elastic-load-balancing-v2';
import { RDSClient } from '@aws-sdk/client-rds';
import { SFNClient } from '@aws-sdk/client-sfn';
import { AWS_CLIENT_OPTIONS } from '../aws';

/** Creating a client makes no request. */
export const aws = {
	appConfig: new AppConfigClient(AWS_CLIENT_OPTIONS),
	autoScaling: new ApplicationAutoScalingClient(AWS_CLIENT_OPTIONS),
	backup: new BackupClient(AWS_CLIENT_OPTIONS),
	cloudWatch: new CloudWatchClient(AWS_CLIENT_OPTIONS),
	ecs: new ECSClient(AWS_CLIENT_OPTIONS),
	loadBalancing: new ElasticLoadBalancingV2Client(AWS_CLIENT_OPTIONS),
	rds: new RDSClient(AWS_CLIENT_OPTIONS),
	stepFunctions: new SFNClient(AWS_CLIENT_OPTIONS)
};
