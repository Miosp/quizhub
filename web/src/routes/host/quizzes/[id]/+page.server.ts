import { fail } from '@sveltejs/kit';
import { app } from '#lib/server/app.ts';
import { actionFailure, formText, loaded, requireSession } from '#lib/server/responses.ts';
import { parseQuestions } from '#lib/server/questions.ts';

export async function load({ locals, params }) {
	return { quiz: await loaded(app.library.quiz(requireSession(locals).accessToken, params.id)) };
}

export const actions = {
	default: async ({ locals, params, request }) => {
		const { accessToken } = requireSession(locals);
		const form = await request.formData();
		const questions = parseQuestions(formText(form, 'questions'));
		if (!questions) return fail(400, { message: 'The questions could not be read.' });
		try {
			await app.library.saveQuiz(accessToken, params.id, { title: formText(form, 'title'), questions });
		} catch (cause) {
			return actionFailure(cause);
		}
		return { saved: true };
	}
};
