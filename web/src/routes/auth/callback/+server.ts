import { error, redirect } from '@sveltejs/kit';
import { app } from '#lib/server/app.ts';
import { RejectedError } from '#lib/server/oidc.ts';
import { matchesState } from '#lib/server/sign-in.ts';

const FAILED = 'Sign-in failed or took too long. Start again.';
const UNAVAILABLE = 'Sign-in is not available right now. Try again in a moment.';

export async function GET({ url, cookies: requestCookies }) {
	const cookies = app.cookies(requestCookies);
	const attempt = cookies.takePendingLogin();
	if (!attempt || !matchesState(attempt, url.searchParams.get('state'))) error(400, FAILED);
	if (url.searchParams.has('error')) error(400, 'Sign-in was cancelled.');
	const code = url.searchParams.get('code');
	if (!code) error(400, FAILED);

	let sessionId: string;
	try {
		const signIn = await app.oidc.signIn(code, attempt);
		sessionId = await app.sessions.create(signIn);
	} catch (cause) {
		console.warn('sign-in failed:', cause instanceof Error ? `${cause.constructor.name} ${cause.message}` : 'unknown');
		if (cause instanceof RejectedError) error(400, FAILED);
		error(503, UNAVAILABLE);
	}
	const previous = cookies.session;
	cookies.setSession(sessionId);
	if (previous) await app.sessions.end(previous).catch(() => console.warn('previous session could not be ended'));
	redirect(303, attempt.returnTo);
}
