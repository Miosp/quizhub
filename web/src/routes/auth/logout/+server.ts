import { error, redirect } from '@sveltejs/kit';
import { app } from '#lib/server/app.ts';

export async function POST({ cookies: requestCookies }) {
	const cookies = app.cookies(requestCookies);
	const sessionId = cookies.session;
	if (sessionId) {
		try {
			await app.sessions.end(sessionId);
		} catch {
			error(503, 'You are still signed in. Try again in a moment.');
		}
	}
	cookies.clearSession();
	cookies.clearLastGame();
	redirect(303, app.oidc.logoutUrl(), { external: [new URL(app.config.oidc.logoutUrl).origin] });
}
