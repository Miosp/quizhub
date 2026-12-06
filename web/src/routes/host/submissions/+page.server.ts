import { app } from '#lib/server/app.ts';
import { loaded, requireSession } from '#lib/server/responses.ts';

export async function load({ locals }) {
	return { submissions: await loaded(app.library.submissions(requireSession(locals).accessToken)) };
}
