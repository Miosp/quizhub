import { app } from '#lib/server/app.ts';
import { actionFailure, formText, loaded, requireAdmin } from '#lib/server/responses.ts';

export async function load({ locals }) {
	return { queue: await loaded(app.library.reviewQueue(requireAdmin(locals).accessToken)) };
}

export const actions = {
	approve: async ({ locals, request }) => {
		const { accessToken } = requireAdmin(locals);
		try {
			await app.library.approve(accessToken, formText(await request.formData(), 'id'));
		} catch (cause) {
			return actionFailure(cause, { repeatable: true });
		}
		return { done: 'Approved. Publishing may take a few seconds.' };
	},
	reject: async ({ locals, request }) => {
		const { accessToken } = requireAdmin(locals);
		const form = await request.formData();
		try {
			await app.library.reject(accessToken, formText(form, 'id'), formText(form, 'reason'));
		} catch (cause) {
			return actionFailure(cause, { repeatable: true });
		}
		return { done: 'Rejected. The author sees your reason.' };
	},
	plan: async ({ locals, request }) => {
		const { accessToken } = requireAdmin(locals);
		const form = await request.formData();
		try {
			await app.hosts.setPlan(accessToken, formText(form, 'hostId').trim(), formText(form, 'plan').trim());
		} catch (cause) {
			return actionFailure(cause, { notFound: 'There is no host with this ID.' });
		}
		return { planSet: 'Plan changed. It applies to new games.' };
	}
};
