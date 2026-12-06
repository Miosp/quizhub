import { app } from '#lib/server/app.ts';
import { actionFailure, formText, loaded, requireSession } from '#lib/server/responses.ts';

export async function load({ locals }) {
	const { accessToken, email } = requireSession(locals);
	return { email, profile: await loaded(app.hosts.profile(accessToken)) };
}

export const actions = {
	default: async ({ locals, request }) => {
		const { accessToken } = requireSession(locals);
		try {
			await app.hosts.rename(accessToken, formText(await request.formData(), 'displayName'));
		} catch (cause) {
			return actionFailure(cause);
		}
		return { saved: true };
	}
};
