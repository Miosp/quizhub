import { app } from '#lib/server/app.ts';
import { deferred, requireSession } from '#lib/server/responses.ts';

export async function load({ locals, cookies }) {
	const results = await deferred(app.library.results(requireSession(locals).accessToken));
	return { results, lastGame: app.cookies(cookies).lastGame };
}
