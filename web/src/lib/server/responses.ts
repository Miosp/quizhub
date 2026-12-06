import { error, fail, isHttpError, isRedirect } from '@sveltejs/kit';
import type { Deferred, Loaded } from '#lib/types.ts';
import type { Session } from './session';
import { ServiceError } from './services/client';

const MESSAGES: Record<string, string> = {
	unauthorized: 'Your sign-in is no longer valid. Sign out and sign in again.',
	game_full: 'This game is full or no longer takes new players.',
	not_in_lobby: 'The game has already started.',
	not_startable: 'The game is not prepared yet, or it has already started.',
	nothing_to_skip: 'There is nothing to skip right now.',
	question_closed: 'Time is up for this question.',
	already_answered: 'You have already answered this question.',
	quiz_limit_reached: 'Your plan allows no more quizzes. Delete one first.',
	publish_quota_used: 'You have used up your publications for this month.',
	already_decided: 'Another admin has already decided.',
	submission_changed:
		'The quiz or its description has changed since your last attempt. Submit again to publish the current version.',
	not_found: 'Not found. It may have been removed.'
};
const UNKNOWN_OUTCOME =
	'The service did not answer in time, so it is unclear whether this was saved. Check before you try again.';
const UNKNOWN_REPEATABLE = 'The service did not answer in time, so it is unclear whether this was saved. It is safe to try again.';
export const NO_SUCH_PIN = 'There is no game with this PIN.';
const UNAVAILABLE = 'The service is starting up. Try again in a few seconds.';
const INTERNAL = 'Something went wrong on our side. Try again.';
/** Long enough for a read from a running database, short enough to feel immediate. */
const DEFER_AFTER_MS = 500;

interface Wording {
	notFound?: string;
	/** Doing it twice has the same effect as once. */
	repeatable?: boolean;
}

/** Text for users; messages of failed validations come from the services. */
export function userMessage(cause: ServiceError, { notFound, repeatable }: Wording = {}): string {
	if (notFound && cause.status === 404) return notFound;
	if (cause.outcomeUnknown) return repeatable ? UNKNOWN_REPEATABLE : UNKNOWN_OUTCOME;
	if (cause.isUnavailable) return UNAVAILABLE;
	if (cause.status >= 500) return INTERNAL;
	return MESSAGES[cause.code] ?? capitalised(cause.message);
}

const capitalised = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;

function asServiceError(cause: unknown): ServiceError {
	if (isRedirect(cause) || isHttpError(cause) || !(cause instanceof ServiceError)) throw cause;
	return cause;
}

/** Data for a page. An unavailable service becomes a state that the page waits out instead of an error. */
export async function loaded<T>(request: Promise<T>, wording?: Wording): Promise<Loaded<T>> {
	try {
		return { state: 'ready', data: await request };
	} catch (cause) {
		const failure = asServiceError(cause);
		if (failure.isUnavailable) return { state: 'waking' };
		error(failure.status, userMessage(failure, wording));
	}
}

/**
 * Like `loaded`, but a slow read, usually one waiting for the database to resume, does not hold up the page: the page
 * shows at once and the data follows in the same response. Data that arrives in time is part of the page, so that the
 * page works without scripts and a failure still becomes an error page with its status.
 */
export async function deferred<T>(request: Promise<T>, wording?: Wording, waitMs = DEFER_AFTER_MS): Promise<Deferred<T>> {
	const later = loaded(request, wording);
	let timer: ReturnType<typeof setTimeout> | undefined;
	const slow = new Promise<null>((resolve) => (timer = setTimeout(resolve, waitMs, null)));
	try {
		return (await Promise.race([later, slow])) ?? { state: 'loading', later };
	} finally {
		clearTimeout(timer);
	}
}

/** Outcome of a form action whose service call failed. */
export function actionFailure(cause: unknown, wording?: Wording) {
	const failure = asServiceError(cause);
	return fail(failure.status, { code: failure.code, message: userMessage(failure, wording) });
}

/** Response of an API route whose service call failed. */
export function apiFailure(cause: unknown, wording?: Wording): Response {
	const failure = asServiceError(cause);
	return Response.json({ error: failure.code, message: userMessage(failure, wording) }, { status: failure.status });
}

/** The session that the request hook has already required. */
export function requireSession(locals: App.Locals): Session {
	if (!locals.session) error(401, 'Sign in first.');
	return locals.session;
}

export function requireAdmin(locals: App.Locals): Session {
	const session = requireSession(locals);
	if (!session.isAdmin) error(403, 'This area is for admins.');
	return session;
}

export function formText(form: FormData, name: string): string {
	const value = form.get(name);
	return typeof value === 'string' ? value : '';
}
