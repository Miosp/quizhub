import type { Session } from './session';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Browsers send `Origin` with every request that may change something. */
export function isForgeable(method: string, originHeader: string | null, origin: string): boolean {
	return !SAFE_METHODS.has(method) && originHeader !== origin;
}

export type Access = 'allow' | 'sign-in' | 'forbid';

const within = (routeId: string, prefix: string) => routeId === prefix || routeId.startsWith(`${prefix}/`);

/** Decides by route ID, which unlike the URL has exactly one spelling. */
export function access(routeId: string, session: Session | null): Access {
	const admin = within(routeId, '/admin');
	const host = within(routeId, '/host') || within(routeId, '/api/host');
	if (!admin && !host) return 'allow';
	if (!session) return 'sign-in';
	return admin && !session.isAdmin ? 'forbid' : 'allow';
}

/** Routes polled by players never look at the host session. */
export function usesSession(routeId: string): boolean {
	return !within(routeId, '/api/play') && !within(routeId, '/auth');
}

export const isApi = (routeId: string) => within(routeId, '/api');
