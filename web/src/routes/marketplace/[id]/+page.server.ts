import { fail, redirect } from '@sveltejs/kit';
import { app } from '#lib/server/app.ts';
import { loginUrl } from '#lib/server/redirects.ts';
import { actionFailure, deferred, formText } from '#lib/server/responses.ts';
import type { Session } from '#lib/server/session.ts';

function signedIn(locals: App.Locals, templateId: string): Session {
	if (!locals.session) redirect(303, loginUrl(`/marketplace/${templateId}`));
	return locals.session;
}

export async function load({ params }) {
	return { template: await deferred(app.library.template(params.id), { notFound: 'There is no such template.' }) };
}

export const actions = {
	copy: async ({ params, locals }) => {
		const { accessToken } = signedIn(locals, params.id);
		let quizId: string;
		try {
			({ id: quizId } = await app.library.copyTemplate(accessToken, params.id));
		} catch (cause) {
			return actionFailure(cause);
		}
		redirect(303, `/host/quizzes/${quizId}`);
	},
	rate: async ({ params, locals, request }) => {
		const { accessToken } = signedIn(locals, params.id);
		const stars = Number(formText(await request.formData(), 'stars'));
		if (!Number.isInteger(stars)) return fail(400, { message: 'Choose 1 to 5 stars.' });
		try {
			await app.library.rate(accessToken, params.id, stars);
		} catch (cause) {
			return actionFailure(cause);
		}
		return { rated: stars };
	}
};
