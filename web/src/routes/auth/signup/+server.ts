import { redirect } from '@sveltejs/kit';
import { app } from '#lib/server/app.ts';
import { safeReturnTo } from '#lib/server/redirects.ts';

/** Like signing in, but starts on the issuer's sign-up page, so that new users are not asked for a passkey first. */
export function GET({ url, cookies }) {
	const attempt = app.oidc.newAttempt();
	const returnTo = safeReturnTo(url.searchParams.get('returnTo'));
	app.cookies(cookies).setPendingLogin({ ...attempt, returnTo });
	redirect(303, app.oidc.signUpUrl(attempt), { external: [new URL(app.config.oidc.authorizeUrl).origin] });
}
