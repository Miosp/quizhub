import { app } from '#lib/server/app.ts';
import { loaded, requireSession } from '#lib/server/responses.ts';

export async function load({ locals }) {
	return { results: await loaded(app.library.results(requireSession(locals).accessToken)) };
}
