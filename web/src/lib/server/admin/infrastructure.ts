import { DescribeScalingActivitiesCommand } from '@aws-sdk/client-application-auto-scaling';
import { DescribeAlarmsCommand, GetMetricDataCommand } from '@aws-sdk/client-cloudwatch';
import { DescribeServicesCommand, DescribeTasksCommand, ListServicesCommand, ListTasksCommand } from '@aws-sdk/client-ecs';
import { DescribeTargetGroupsCommand, DescribeTargetHealthCommand } from '@aws-sdk/client-elastic-load-balancing-v2';
import { DescribeDBClustersCommand, DescribeDBInstancesCommand } from '@aws-sdk/client-rds';
import { aws } from './clients';

const SERVICES_PER_DESCRIBE = 10;
const TASKS_PER_DESCRIBE = 100;
const METRIC_WINDOW_MS = 15 * 60_000;
const METRIC_PERIOD_SECONDS = 60;
const MAX_SCALING_ACTIVITIES = 15;
const MAX_ALARMS = 100;

function chunks<T>(items: T[], size: number): T[][] {
	const result: T[][] = [];
	for (let start = 0; start < items.length; start += size) result.push(items.slice(start, start + size));
	return result;
}

async function describeServices(cluster: string) {
	const { serviceArns = [] } = await aws.ecs.send(new ListServicesCommand({ cluster, maxResults: 100 }));
	const pages = await Promise.all(
		chunks(serviceArns, SERVICES_PER_DESCRIBE).map((services) =>
			aws.ecs.send(new DescribeServicesCommand({ cluster, services }))
		)
	);
	return pages.flatMap((page) => page.services ?? []);
}

/** Desired and running tasks per service, with the running ones split by zone. */
export async function serviceOverview(cluster: string) {
	const services = await describeServices(cluster);
	const tasks = await Promise.all(
		services.map(async ({ serviceName }) => {
			const { taskArns = [] } = await aws.ecs.send(
				new ListTasksCommand({ cluster, serviceName, desiredStatus: 'RUNNING', maxResults: TASKS_PER_DESCRIBE })
			);
			if (taskArns.length === 0) return [];
			return (await aws.ecs.send(new DescribeTasksCommand({ cluster, tasks: taskArns }))).tasks ?? [];
		})
	);
	return services.map((service, index) => {
		const zones: Record<string, number> = {};
		for (const task of tasks[index] ?? []) {
			if (task.lastStatus !== 'RUNNING') continue;
			const zone = task.availabilityZone ?? 'unknown';
			zones[zone] = (zones[zone] ?? 0) + 1;
		}
		return {
			name: service.serviceName ?? '',
			desired: service.desiredCount ?? 0,
			running: service.runningCount ?? 0,
			pending: service.pendingCount ?? 0,
			zones
		};
	});
}

async function targetGroups(cluster: string): Promise<string[]> {
	const services = await describeServices(cluster);
	const arns = services.flatMap((service) => service.loadBalancers?.map((balancer) => balancer.targetGroupArn) ?? []);
	return [...new Set(arns.filter((arn) => arn !== undefined))];
}

export async function targetHealth(cluster: string) {
	const groups = await targetGroups(cluster);
	const results = await Promise.all(
		groups.map((TargetGroupArn) => aws.loadBalancing.send(new DescribeTargetHealthCommand({ TargetGroupArn })))
	);
	return results.flatMap(({ TargetHealthDescriptions = [] }, index) =>
		TargetHealthDescriptions.map(({ Target, TargetHealth }) => ({
			group: groups[index]?.split('/')[1] ?? '',
			target: `${Target?.Id ?? ''}:${Target?.Port ?? ''}`,
			zone: Target?.AvailabilityZone ?? '-',
			state: TargetHealth?.State ?? 'unknown'
		}))
	);
}

/** Requests and p95 latency per zone over the last minutes. */
export async function zoneMetrics(cluster: string) {
	const groups = await targetGroups(cluster);
	if (groups.length === 0) return [];
	const { TargetGroups = [] } = await aws.loadBalancing.send(new DescribeTargetGroupsCommand({ TargetGroupArns: groups }));
	const balancerArn = TargetGroups.flatMap((group) => group.LoadBalancerArns ?? [])[0];
	const balancer = balancerArn?.split(':loadbalancer/')[1];
	if (!balancer) return [];

	const search = (metric: string, statistic: string) =>
		`SEARCH('{AWS/ApplicationELB,AvailabilityZone,LoadBalancer} MetricName="${metric}" LoadBalancer="${balancer}"', '${statistic}', ${METRIC_PERIOD_SECONDS})`;
	const { MetricDataResults = [] } = await aws.cloudWatch.send(
		new GetMetricDataCommand({
			StartTime: new Date(Date.now() - METRIC_WINDOW_MS),
			EndTime: new Date(),
			ScanBy: 'TimestampDescending',
			MetricDataQueries: [
				{ Id: 'requests', Expression: search('RequestCount', 'Sum'), Label: "${PROP('Dim.AvailabilityZone')}" },
				{ Id: 'latency', Expression: search('TargetResponseTime', 'p95'), Label: "${PROP('Dim.AvailabilityZone')}" }
			]
		})
	);
	const zones = [...new Set(MetricDataResults.map((result) => result.Label ?? ''))].sort();
	const values = (id: string, zone: string) =>
		MetricDataResults.find((result) => result.Id === id && result.Label === zone)?.Values ?? [];
	return zones.map((zone) => ({
		zone,
		requests: values('requests', zone).reduce((sum, value) => sum + value, 0),
		p95Ms: values('latency', zone)[0] === undefined ? null : Math.round((values('latency', zone)[0] ?? 0) * 1000)
	}));
}

export async function scalingActivities(cluster: string) {
	const { ScalingActivities = [] } = await aws.autoScaling.send(
		new DescribeScalingActivitiesCommand({ ServiceNamespace: 'ecs', MaxResults: 50 })
	);
	return ScalingActivities.filter((activity) => activity.ResourceId?.startsWith(`service/${cluster.split('/').at(-1)}/`))
		.slice(0, MAX_SCALING_ACTIVITIES)
		.map((activity) => ({
			time: activity.StartTime?.toISOString() ?? null,
			service: activity.ResourceId?.split('/').at(-1) ?? '',
			description: activity.Description ?? '',
			status: activity.StatusCode ?? ''
		}));
}

export async function alarms() {
	const { MetricAlarms = [], CompositeAlarms = [] } = await aws.cloudWatch.send(
		new DescribeAlarmsCommand({ MaxRecords: MAX_ALARMS, AlarmTypes: ['MetricAlarm', 'CompositeAlarm'] })
	);
	return [...MetricAlarms, ...CompositeAlarms].map((alarm) => ({
		name: alarm.AlarmName ?? '',
		state: alarm.StateValue ?? 'INSUFFICIENT_DATA',
		since: alarm.StateUpdatedTimestamp?.toISOString() ?? null
	}));
}

export async function databaseInstances(clusterId: string) {
	const { DBClusters = [] } = await aws.rds.send(new DescribeDBClustersCommand({ DBClusterIdentifier: clusterId }));
	const cluster = DBClusters[0];
	const members = cluster?.DBClusterMembers ?? [];
	const { DBInstances = [] } = await aws.rds.send(
		new DescribeDBInstancesCommand({ Filters: [{ Name: 'db-cluster-id', Values: [clusterId] }] })
	);
	return {
		status: cluster?.Status ?? 'unknown',
		instances: DBInstances.map((instance) => ({
			name: instance.DBInstanceIdentifier ?? '',
			zone: instance.AvailabilityZone ?? '-',
			status: instance.DBInstanceStatus ?? 'unknown',
			isWriter: members.some((m) => m.DBInstanceIdentifier === instance.DBInstanceIdentifier && m.IsClusterWriter)
		}))
	};
}
