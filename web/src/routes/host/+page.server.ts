import { redirect } from '@sveltejs/kit';
import { app } from '#lib/server/app.ts';
import { actionFailure, formText, loaded, requireSession } from '#lib/server/responses.ts';

export async function load({ locals, cookies }) {
	const { accessToken } = requireSession(locals);
	const [quizzes, plan] = await Promise.all([loaded(app.library.quizzes(accessToken)), loaded(app.hosts.plan(accessToken))]);
	return { quizzes, plan, lastGame: app.cookies(cookies).lastGame };
}

export const actions = {
	create: async ({ locals, request }) => {
		const { accessToken } = requireSession(locals);
		const title = formText(await request.formData(), 'title');
		let quizId: string;
		try {
			({ id: quizId } = await app.library.createQuiz(accessToken, { title, questions: [] }));
		} catch (cause) {
			return actionFailure(cause);
		}
		redirect(303, `/host/quizzes/${quizId}`);
	},
	delete: async ({ locals, request }) => {
		const { accessToken } = requireSession(locals);
		try {
			await app.library.deleteQuiz(accessToken, formText(await request.formData(), 'quizId'));
		} catch (cause) {
			return actionFailure(cause);
		}
	},
	play: async ({ locals, request, cookies }) => {
		const { accessToken } = requireSession(locals);
		let gameId: string;
		try {
			({ id: gameId } = await app.game.create(accessToken, formText(await request.formData(), 'quizId')));
		} catch (cause) {
			return actionFailure(cause);
		}
		app.cookies(cookies).setLastGame(gameId);
		redirect(303, `/host/games/${gameId}`);
	}
};
