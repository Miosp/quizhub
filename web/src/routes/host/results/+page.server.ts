import { app } from '#lib/server/app.ts';
import { deferred, requireSession } from '#lib/server/responses.ts';

export async function load({ locals }) {
	return { results: await deferred(app.library.results(requireSession(locals).accessToken)) };
}
