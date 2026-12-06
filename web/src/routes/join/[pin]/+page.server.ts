import { redirect } from '@sveltejs/kit';
import { app } from '#lib/server/app.ts';
import { NO_SUCH_PIN, actionFailure, formText, loaded } from '#lib/server/responses.ts';

export async function load({ params, cookies }) {
	app.cookies(cookies).ensureGuest();
	return { pin: params.pin, game: await loaded(app.game.findByPin(params.pin), { notFound: NO_SUCH_PIN }) };
}

export const actions = {
	default: async ({ params, request, cookies }) => {
		const nickname = formText(await request.formData(), 'nickname');
		const guestId = app.cookies(cookies).ensureGuest();
		let gameId: string;
		try {
			({ gameId } = await app.game.findByPin(params.pin));
			await app.game.join(guestId, gameId, nickname);
		} catch (cause) {
			return actionFailure(cause, { notFound: NO_SUCH_PIN });
		}
		redirect(303, `/play/${gameId}`);
	}
};
