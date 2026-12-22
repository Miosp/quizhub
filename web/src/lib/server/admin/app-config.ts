import {
	CreateHostedConfigurationVersionCommand,
	GetHostedConfigurationVersionCommand,
	ListConfigurationProfilesCommand,
	ListDeploymentStrategiesCommand,
	ListDeploymentsCommand,
	ListHostedConfigurationVersionsCommand,
	StartDeploymentCommand,
	StopDeploymentCommand,
	type DeploymentSummary
} from '@aws-sdk/client-appconfig';
import { aws } from './clients';

const SHOWN_DEPLOYMENTS = 15;
const DEPLOYMENTS_PER_PAGE = 50;
const MAX_DEPLOYMENT_PAGES = 20;
const SUCCESSFUL = 'COMPLETE';
/** Every other state is final. */
const RUNNING_STATES = new Set<string>(['DEPLOYING', 'BAKING', 'VALIDATING', 'ROLLING_BACK']);
const OWN_STRATEGY_PREFIX = 'quizhub-';
const GRADUAL_SUFFIX = '-gradual';
const INSTANT_SUFFIX = '-instant';
/** Added to flags by AppConfig, so they differ between versions with the same settings. */
const GENERATED_KEYS = new Set(['_createdAt', '_updatedAt']);
const FEATURE_FLAGS_TYPE = 'AWS.AppConfig.FeatureFlags';
const JSON_TYPE = 'application/json';

export interface AppConfigIds {
	application: string;
	environment: string;
}

export interface ProfileView {
	id: string;
	name: string;
	isFlags: boolean;
	latestVersion: number | null;
	/** Version of the last successful deployment. */
	deployedVersion: number | null;
	/** Number of the last deployment that has ended, successfully or not. */
	endedDeployment: number | null;
	/** Deployed content, or the latest one before the first deployment. Newer versions may have been rolled back. */
	content: string;
}

/** The form was filled in before another deployment succeeded. */
export class StaleFormError extends Error {}

const versionKey = ({ application }: AppConfigIds, profileId: string) => ({
	ApplicationId: application,
	ConfigurationProfileId: profileId
});

async function latestVersion(ids: AppConfigIds, profileId: string): Promise<number | null> {
	const { Items = [] } = await aws.appConfig.send(
		new ListHostedConfigurationVersionsCommand({ ...versionKey(ids, profileId), MaxResults: 1 })
	);
	return Items[0]?.VersionNumber ?? null;
}

async function contentOf(ids: AppConfigIds, profileId: string, version: number): Promise<string> {
	const { Content } = await aws.appConfig.send(
		new GetHostedConfigurationVersionCommand({ ...versionKey(ids, profileId), VersionNumber: version })
	);
	return new TextDecoder().decode(Content);
}

/** Deployments of the environment, newest first, page by page. */
async function* deploymentPages({ application, environment }: AppConfigIds): AsyncGenerator<DeploymentSummary[]> {
	let token: string | undefined;
	for (let page = 0; page < MAX_DEPLOYMENT_PAGES; page++) {
		const { Items = [], NextToken } = await aws.appConfig.send(
			new ListDeploymentsCommand({
				ApplicationId: application,
				EnvironmentId: environment,
				MaxResults: DEPLOYMENTS_PER_PAGE,
				NextToken: token
			})
		);
		yield Items;
		token = NextToken;
		if (!token) return;
	}
}

const isRunning = ({ State }: DeploymentSummary) => State !== undefined && RUNNING_STATES.has(State);

/** By profile name: the version of the last successful deployment, and the number of the last one that has ended. */
async function pastDeployments(ids: AppConfigIds, names: string[]) {
	const deployed = new Map<string, number>();
	const ended = new Map<string, number>();
	for await (const page of deploymentPages(ids)) {
		for (const deployment of page) {
			const { ConfigurationName = '', ConfigurationVersion, DeploymentNumber = 0, State } = deployment;
			if (!isRunning(deployment) && !ended.has(ConfigurationName)) ended.set(ConfigurationName, DeploymentNumber);
			if (State !== SUCCESSFUL || deployed.has(ConfigurationName)) continue;
			deployed.set(ConfigurationName, Number(ConfigurationVersion));
		}
		if (names.every((name) => deployed.has(name))) break;
	}
	return { deployed, ended };
}

async function hostedProfiles({ application }: AppConfigIds) {
	const { Items = [] } = await aws.appConfig.send(new ListConfigurationProfilesCommand({ ApplicationId: application }));
	return Items.filter((profile) => profile.LocationUri === 'hosted');
}

export async function profiles(ids: AppConfigIds): Promise<ProfileView[]> {
	const hosted = await hostedProfiles(ids);
	const { deployed, ended } = await pastDeployments(
		ids,
		hosted.map(({ Name = '' }) => Name)
	);
	return Promise.all(
		hosted.map(async ({ Id: id = '', Name: name = '', Type }) => {
			const latest = await latestVersion(ids, id);
			const deployedVersion = deployed.get(name) ?? null;
			const base = deployedVersion ?? latest;
			const content = base === null ? '' : pretty(await contentOf(ids, id, base));
			const endedDeployment = ended.get(name) ?? null;
			return { id, name, isFlags: Type === FEATURE_FLAGS_TYPE, latestVersion: latest, deployedVersion, endedDeployment, content };
		})
	);
}

/** Comparable form of a document, without key order and generated values. */
function canonical(content: string): string {
	return JSON.stringify(JSON.parse(content), (_, value: unknown) => {
		if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
		const entries = Object.entries(value).filter(([key]) => !GENERATED_KEYS.has(key));
		return Object.fromEntries(entries.sort(([a], [b]) => a.localeCompare(b)));
	});
}

function pretty(content: string): string {
	try {
		return JSON.stringify(JSON.parse(content), null, 2);
	} catch {
		return content;
	}
}

/** Newest first, including rolled back ones. */
export async function deployments(ids: AppConfigIds) {
	const newest: DeploymentSummary[] = (await deploymentPages(ids).next()).value ?? [];
	return newest.slice(0, SHOWN_DEPLOYMENTS).map((deployment) => ({
		number: deployment.DeploymentNumber ?? 0,
		profile: deployment.ConfigurationName ?? '',
		version: deployment.ConfigurationVersion ?? '',
		state: deployment.State ?? '',
		running: isRunning(deployment),
		percent: deployment.PercentageComplete ?? 0,
		startedAt: deployment.StartedAt?.toISOString() ?? null,
		completedAt: deployment.CompletedAt?.toISOString() ?? null
	}));
}

export interface Strategy {
	id: string;
	name: string;
	minutes: number;
}

/** Those of this project first, before the ones that every account has. */
export async function strategies(): Promise<Strategy[]> {
	const { Items = [] } = await aws.appConfig.send(new ListDeploymentStrategiesCommand({ MaxResults: 50 }));
	const all = Items.map((strategy) => ({
		id: strategy.Id ?? '',
		name: strategy.Name ?? '',
		minutes: (strategy.DeploymentDurationInMinutes ?? 0) + (strategy.FinalBakeTimeInMinutes ?? 0)
	}));
	const isOwn = ({ name }: Strategy) => Number(name.startsWith(OWN_STRATEGY_PREFIX));
	return all.sort((a, b) => isOwn(b) - isOwn(a) || a.name.localeCompare(b.name));
}

/**
 * ID of the strategy to suggest. A bad flag has to be noticed before it reaches everyone. Other changes are wanted at
 * once, and an environment takes no other deployment while a gradual one runs.
 */
export function defaultStrategy(available: Strategy[], isFlags: boolean): string {
	const suffix = isFlags ? GRADUAL_SUFFIX : INSTANT_SUFFIX;
	return (available.find(({ name }) => name.endsWith(suffix)) ?? available[0])?.id ?? '';
}

export interface Change {
	profileId: string;
	/** Deployed version that the content is based on. */
	deployedVersion: number | null;
	/** Latest version at that time; AppConfig rejects the change if there is a newer one. */
	baseVersion: number | null;
	content: string;
	strategyId: string;
}

export async function deploy(ids: AppConfigIds, change: Change): Promise<void> {
	const profile = (await hostedProfiles(ids)).find(({ Id }) => Id === change.profileId);
	const name = profile?.Name ?? '';
	const deployed = (await pastDeployments(ids, [name])).deployed.get(name) ?? null;
	if (deployed !== change.deployedVersion) throw new StaleFormError();
	const version = (await undeployedVersion(ids, change, deployed)) ?? (await createVersion(ids, change));
	await aws.appConfig.send(
		new StartDeploymentCommand({
			ApplicationId: ids.application,
			EnvironmentId: ids.environment,
			ConfigurationProfileId: change.profileId,
			ConfigurationVersion: String(version),
			DeploymentStrategyId: change.strategyId
		})
	);
}

/** Latest version if it already has this content, left by a deployment that did not start or was rolled back. */
async function undeployedVersion(ids: AppConfigIds, change: Change, deployed: number | null): Promise<number | null> {
	const latest = await latestVersion(ids, change.profileId);
	if (latest === null || latest === deployed) return null;
	const content = await contentOf(ids, change.profileId, latest);
	return canonical(content) === canonical(change.content) ? latest : null;
}

async function createVersion(ids: AppConfigIds, change: Change): Promise<number | undefined> {
	const { VersionNumber } = await aws.appConfig.send(
		new CreateHostedConfigurationVersionCommand({
			...versionKey(ids, change.profileId),
			Content: new TextEncoder().encode(change.content),
			ContentType: JSON_TYPE,
			LatestVersionNumber: change.baseVersion ?? undefined
		})
	);
	return VersionNumber;
}

export async function stop(ids: AppConfigIds, deploymentNumber: number): Promise<void> {
	await aws.appConfig.send(
		new StopDeploymentCommand({
			ApplicationId: ids.application,
			EnvironmentId: ids.environment,
			DeploymentNumber: deploymentNumber
		})
	);
}
