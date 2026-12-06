import { redirect } from '@sveltejs/kit';
import { app } from '#lib/server/app.ts';
import { actionFailure, formText, loaded, requireSession } from '#lib/server/responses.ts';

export async function load({ locals, params }) {
	// Used without scripts; otherwise the page sends one that survives a reload.
	const fallbackSubmissionId = crypto.randomUUID();
	return { fallbackSubmissionId, quiz: await loaded(app.library.quiz(requireSession(locals).accessToken, params.id)) };
}

export const actions = {
	default: async ({ locals, params, request }) => {
		const { accessToken } = requireSession(locals);
		const form = await request.formData();
		try {
			await app.library.publish(accessToken, params.id, formText(form, 'submissionId'), formText(form, 'description'));
		} catch (cause) {
			return actionFailure(cause);
		}
		redirect(303, '/host/submissions');
	}
};
