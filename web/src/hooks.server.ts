import { error, redirect } from '@sveltejs/kit';
import type { Handle, HandleServerError, ServerInit } from '@sveltejs/kit/hooks';
import { app, initApp } from '#lib/server/app.ts';
import { access, isApi, isForgeable, usesSession } from '#lib/server/guard.ts';
import { loginUrl } from '#lib/server/redirects.ts';

export const init: ServerInit = () => initApp();

export const handle: Handle = async ({ event, resolve }) => {
	const { config, identity, sessions } = app;
	const { method, headers } = event.request;
	const routeId = event.route.id ?? '';

	event.locals.session = null;
	event.locals.sessionUnavailable = false;

	if (isForgeable(method, headers.get('origin'), config.origin)) {
		return new Response('Cross-site request rejected', { status: 403 });
	}

	const cookies = app.cookies(event.cookies);
	const sessionId = cookies.session;
	if (sessionId && usesSession(routeId)) {
		try {
			event.locals.session = await sessions.load(sessionId);
			if (!event.locals.session) cookies.clearSession();
		} catch (cause) {
			console.error('session unavailable:', cause instanceof Error ? cause.name : 'unknown');
			event.locals.sessionUnavailable = true;
		}
	}

	const decision = access(routeId, event.locals.session);
	if (decision === 'sign-in') {
		if (event.locals.sessionUnavailable) error(503, 'Sign-in is not available right now. Try again in a moment.');
		if (isApi(routeId)) return Response.json({ error: 'unauthorized', message: 'Sign in first.' }, { status: 401 });
		const target = method === 'GET' ? event.url.pathname + event.url.search : event.url.pathname;
		redirect(303, loginUrl(target));
	}
	if (decision === 'forbid') error(403, 'This area is for admins.');

	const response = await resolve(event);
	response.headers.set('cache-control', 'private, no-store');
	response.headers.set('x-az', identity.zone);
	response.headers.set('x-task', identity.task);
	allowSignInRedirects(response.headers);
	return response;
};

/** Browsers apply `form-action` to redirects too, and signing in or out can end a form submission. */
function allowSignInRedirects(headers: Headers): void {
	const policy = headers.get('content-security-policy');
	if (!policy) return;
	const { authorizeUrl, logoutUrl } = app.config.oidc;
	const origins = [...new Set([new URL(authorizeUrl).origin, new URL(logoutUrl).origin])].join(' ');
	headers.set('content-security-policy', policy.replace("form-action 'self'", `form-action 'self' ${origins}`));
}

export const handleError: HandleServerError = ({ error: cause, kind, event }) => {
	if (kind === 'unknown') console.error(event.route.id, cause instanceof Error ? cause.stack : 'unknown error');
};
