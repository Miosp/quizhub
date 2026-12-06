import { app } from '#lib/server/app.ts';
import { deferred, requireSession } from '#lib/server/responses.ts';

export async function load({ locals }) {
	return { submissions: await deferred(app.library.submissions(requireSession(locals).accessToken)) };
}
