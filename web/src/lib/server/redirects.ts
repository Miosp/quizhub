const PLACEHOLDER_ORIGIN = 'http://internal.invalid';
const AUTH_PREFIX = '/auth/';
export const DEFAULT_RETURN_TO = '/host';

/** Reduces a requested redirect target to a path on this site. */
export function safeReturnTo(target: string | null | undefined): string {
	if (!target?.startsWith('/')) return DEFAULT_RETURN_TO;
	let url: URL;
	try {
		url = new URL(target, PLACEHOLDER_ORIGIN);
	} catch {
		return DEFAULT_RETURN_TO;
	}
	// Normalisation can produce a path starting with "//", which browsers read as another host.
	if (url.origin !== PLACEHOLDER_ORIGIN || url.pathname.startsWith('//') || url.pathname.startsWith(AUTH_PREFIX)) {
		return DEFAULT_RETURN_TO;
	}
	return url.pathname + url.search + url.hash;
}

export function loginUrl(returnTo: string): string {
	return `/auth/login?returnTo=${encodeURIComponent(returnTo)}`;
}
