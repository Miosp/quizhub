import { error, fail } from '@sveltejs/kit';
import * as appConfig from '#lib/server/admin/app-config.ts';
import { panel } from '#lib/server/admin/panel.ts';
import { app } from '#lib/server/app.ts';
import { formText, requireAdmin } from '#lib/server/responses.ts';

const STALE = 'Another deployment has completed since this page was loaded. Check the values below and try again.';

function ids(): appConfig.AppConfigIds {
	const { appConfigApplication: application, appConfigEnvironment: environment } = app.config.admin;
	if (!application || !environment) error(404, 'Not found.');
	return { application, environment };
}

/** AppConfig explains rejected versions and conflicting deployments in its messages. */
function appConfigFailure(cause: unknown) {
	if (cause instanceof appConfig.StaleFormError) return fail(409, { message: STALE });
	console.error('AppConfig change failed:', cause instanceof Error ? cause.name : 'unknown');
	const clientFault = (cause as { $fault?: string }).$fault === 'client' && cause instanceof Error;
	const message = clientFault ? `${cause.name}: ${cause.message}` : 'AppConfig did not respond. Check the deployments before you try again.';
	return fail(clientFault ? 400 : 502, { message });
}

export function load({ locals }) {
	requireAdmin(locals);
	const target = ids();
	return {
		profiles: panel(async () => {
			const [profiles, strategies] = await Promise.all([appConfig.profiles(target), appConfig.strategies()]);
			const withStrategy = profiles.map((profile) => ({ ...profile, strategyId: appConfig.defaultStrategy(strategies, profile.isFlags) }));
			return { profiles: withStrategy, strategies };
		}),
		deployments: panel(() => appConfig.deployments(target))
	};
}

export const actions = {
	deploy: async ({ locals, request }) => {
		const { hostId } = requireAdmin(locals);
		const form = await request.formData();
		const content = formText(form, 'content');
		try {
			JSON.parse(content);
		} catch {
			return fail(400, { message: 'This is not valid JSON.' });
		}
		const change = {
			profileId: formText(form, 'profileId'),
			strategyId: formText(form, 'strategyId'),
			deployedVersion: Number(formText(form, 'deployedVersion')) || null,
			baseVersion: Number(formText(form, 'baseVersion')) || null,
			content
		};
		try {
			await appConfig.deploy(ids(), change);
		} catch (cause) {
			return appConfigFailure(cause);
		}
		console.info(JSON.stringify({ action: 'appconfig-deploy', hostId, profile: change.profileId }));
		return { done: 'Deployment started.' };
	},
	stop: async ({ locals, request }) => {
		const { hostId } = requireAdmin(locals);
		const number = Number(formText(await request.formData(), 'number'));
		if (!Number.isInteger(number)) return fail(400, { message: 'Unknown deployment.' });
		try {
			await appConfig.stop(ids(), number);
		} catch (cause) {
			return appConfigFailure(cause);
		}
		console.info(JSON.stringify({ action: 'appconfig-stop', hostId, number }));
		return { done: 'Deployment stopped.' };
	}
};
