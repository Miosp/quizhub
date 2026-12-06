import { app } from '#lib/server/app.ts';
import { apiFailure } from '#lib/server/responses.ts';

export async function GET({ params, cookies }) {
	const guestId = app.cookies(cookies).guest;
	if (!guestId) return Response.json({ error: 'unauthorized' }, { status: 401 });
	try {
		return Response.json(await app.game.playerView(guestId, params.gameId));
	} catch (cause) {
		return apiFailure(cause);
	}
}
