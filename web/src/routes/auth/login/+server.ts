import { redirect } from '@sveltejs/kit';
import { app } from '#lib/server/app.ts';
import { safeReturnTo } from '#lib/server/redirects.ts';

export function GET({ url, cookies }) {
	const attempt = app.oidc.newAttempt();
	const returnTo = safeReturnTo(url.searchParams.get('returnTo'));
	app.cookies(cookies).setPendingLogin({ ...attempt, returnTo });
	redirect(303, app.oidc.authorizationUrl(attempt), { external: [new URL(app.config.oidc.authorizeUrl).origin] });
}
