import { redirect } from '@sveltejs/kit';
import { app } from '#lib/server/app.ts';
import { NO_SUCH_PIN, actionFailure, formText, loaded } from '#lib/server/responses.ts';
import { ServiceError } from '#lib/server/services/client.ts';

const NOT_FOUND = 404;

export async function load({ params, cookies }) {
	const guests = app.cookies(cookies);
	const returningGuest = guests.guest;
	guests.ensureGuest();
	const game = await loaded(findGame(params.pin, returningGuest), { notFound: NO_SUCH_PIN });
	if (game.state === 'ready' && game.data.joined) redirect(303, `/play/${game.data.gameId}`);
	return { pin: params.pin, game };
}

async function findGame(pin: string, returningGuest: string | undefined) {
	const game = await app.game.findByPin(pin);
	return { ...game, joined: returningGuest !== undefined && (await hasJoined(returningGuest, game.gameId)) };
}

async function hasJoined(guestId: string, gameId: string): Promise<boolean> {
	try {
		await app.game.playerView(guestId, gameId);
		return true;
	} catch (cause) {
		if (cause instanceof ServiceError && cause.status === NOT_FOUND) return false;
		throw cause;
	}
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
