import {
	CreateHostedConfigurationVersionCommand,
	GetHostedConfigurationVersionCommand,
	ListConfigurationProfilesCommand,
	ListDeploymentsCommand,
	ListHostedConfigurationVersionsCommand,
	StartDeploymentCommand
} from '@aws-sdk/client-appconfig';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StaleFormError, deploy, profiles } from '#lib/server/admin/app-config.ts';
import { aws } from '#lib/server/admin/clients.ts';

const IDS = { application: 'app', environment: 'env' };
const flags = (enabled: boolean, updatedAt: string) =>
	JSON.stringify({ values: { bad: { enabled, _updatedAt: updatedAt } }, flags: {}, version: '1' });

interface Deployment {
	DeploymentNumber: number;
	ConfigurationName: string;
	ConfigurationVersion: string;
	State: string;
}

let contents: string[];
let pages: Deployment[][];
let created: CreateHostedConfigurationVersionCommand[];
let started: StartDeploymentCommand[];

const deployment = (number: number, version: string, state: string, name = 'features'): Deployment => ({
	DeploymentNumber: number,
	ConfigurationName: name,
	ConfigurationVersion: version,
	State: state
});

beforeEach(() => {
	contents = [flags(false, 'a'), flags(true, 'b')];
	pages = [[deployment(2, '2', 'ROLLED_BACK')], [deployment(1, '1', 'COMPLETE')]];
	created = [];
	started = [];
	vi.spyOn(aws.appConfig, 'send').mockImplementation(async (command: unknown) => {
		if (command instanceof ListConfigurationProfilesCommand) {
			return { Items: [{ Id: 'p', Name: 'features', LocationUri: 'hosted', Type: 'AWS.AppConfig.FeatureFlags' }] };
		}
		if (command instanceof ListHostedConfigurationVersionsCommand) return { Items: [{ VersionNumber: contents.length }] };
		if (command instanceof GetHostedConfigurationVersionCommand) {
			return { Content: new TextEncoder().encode(contents[(command.input.VersionNumber ?? 0) - 1]) };
		}
		if (command instanceof ListDeploymentsCommand) {
			const page = Number(command.input.NextToken ?? 0);
			return { Items: pages[page], NextToken: page + 1 < pages.length ? String(page + 1) : undefined };
		}
		if (command instanceof CreateHostedConfigurationVersionCommand) {
			created.push(command);
			return { VersionNumber: contents.length + 1 };
		}
		if (command instanceof StartDeploymentCommand) started.push(command);
		return {};
	});
});
afterEach(() => vi.restoreAllMocks());

const change = (content: string, deployedVersion: number | null = 1) => ({
	profileId: 'p',
	strategyId: 's',
	deployedVersion,
	baseVersion: 2,
	content
});

describe('profiles', () => {
	it('start from the last successful deployment, not from a rolled back version', async () => {
		const [profile] = await profiles(IDS);
		expect(profile).toMatchObject({ deployedVersion: 1, latestVersion: 2 });
		expect(JSON.parse(profile?.content ?? '').values.bad.enabled).toBe(false);
	});

	it('skip reverted and unfinished deployments, and those of other profiles', async () => {
		pages = [[deployment(5, '9', 'COMPLETE', 'plans'), deployment(4, '2', 'REVERTED'), deployment(3, '2', 'BAKING'), deployment(1, '1', 'COMPLETE')]];
		expect((await profiles(IDS))[0]?.deployedVersion).toBe(1);
	});

	it('start from the latest version before the first deployment', async () => {
		pages = [[]];
		const [profile] = await profiles(IDS);
		expect(profile).toMatchObject({ deployedVersion: null, latestVersion: 2 });
		expect(JSON.parse(profile?.content ?? '').values.bad.enabled).toBe(true);
	});
});

describe('deploying', () => {
	it('creates a version for new content', async () => {
		await deploy(IDS, change(JSON.stringify({ values: {}, flags: {}, version: '1' })));
		expect(created[0]?.input.LatestVersionNumber).toBe(2);
		expect(started[0]?.input.ConfigurationVersion).toBe('3');
	});

	it('uses an existing version with the same content', async () => {
		const sameContent = JSON.stringify({ version: '1', flags: {}, values: { bad: { _updatedAt: 'a', enabled: true } } }, null, 2);
		await deploy(IDS, change(sameContent));
		expect(created).toEqual([]);
		expect(started[0]?.input.ConfigurationVersion).toBe('2');
	});

	it('refuses a form that is based on an outdated deployment', async () => {
		pages = [[deployment(3, '2', 'COMPLETE')]];
		await expect(deploy(IDS, change('{}'))).rejects.toBeInstanceOf(StaleFormError);
		expect([...created, ...started]).toEqual([]);
	});
});
