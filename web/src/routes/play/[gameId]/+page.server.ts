import { redirect } from '@sveltejs/kit';
import { app } from '#lib/server/app.ts';
import { loaded } from '#lib/server/responses.ts';

export async function load({ params, cookies }) {
	const guestId = app.cookies(cookies).guest;
	if (!guestId) redirect(303, '/');
	return { gameId: params.gameId, player: await loaded(app.game.playerView(guestId, params.gameId)) };
}
