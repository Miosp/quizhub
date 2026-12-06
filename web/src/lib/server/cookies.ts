import type { Cookies } from '@sveltejs/kit';
import type { LoginAttempt } from './oidc';
import { safeReturnTo } from './redirects';
import { SESSION_LIFETIME_MS } from './session';

const LOGIN_LIFETIME_SECONDS = 10 * 60;
const GUEST_LIFETIME_SECONDS = 24 * 60 * 60;
const LAST_GAME_LIFETIME_SECONDS = 6 * 60 * 60;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export interface PendingLogin extends LoginAttempt {
	returnTo: string;
}

/** Cookies of one request. With HTTPS they use the `__Host-` prefix, so other subdomains cannot set them. */
export class AppCookies {
	constructor(
		private readonly cookies: Cookies,
		private readonly secure: boolean
	) {}

	get session(): string | undefined {
		return this.#get('session');
	}

	setSession(id: string): void {
		this.#set('session', id, SESSION_LIFETIME_MS / 1000);
	}

	clearSession(): void {
		this.#clear('session');
	}

	setPendingLogin(login: PendingLogin): void {
		this.#set('login', Buffer.from(JSON.stringify(login)).toString('base64url'), LOGIN_LIFETIME_SECONDS);
	}

	/** Reads and removes the sign-in attempt, so that it can only be completed once. */
	takePendingLogin(): PendingLogin | null {
		const value = this.#get('login');
		this.#clear('login');
		if (!value) return null;
		try {
			const login: Partial<Record<keyof PendingLogin, unknown>> = JSON.parse(Buffer.from(value, 'base64url').toString());
			const { state, nonce, verifier, returnTo } = login;
			if (typeof state !== 'string' || typeof nonce !== 'string' || typeof verifier !== 'string') return null;
			if (!state || !nonce || !verifier) return null;
			return { state, nonce, verifier, returnTo: safeReturnTo(typeof returnTo === 'string' ? returnTo : null) };
		} catch {
			return null;
		}
	}

	get guest(): string | undefined {
		const id = this.#get('guest');
		return id && UUID_V4.test(id) ? id : undefined;
	}

	/** The guest session exists before joining, so a repeated join is recognised as the same player. */
	ensureGuest(): string {
		const id = this.guest ?? crypto.randomUUID();
		this.#set('guest', id, GUEST_LIFETIME_SECONDS);
		return id;
	}

	get lastGame(): string | undefined {
		return this.#get('last-game');
	}

	setLastGame(id: string): void {
		this.#set('last-game', id, LAST_GAME_LIFETIME_SECONDS);
	}

	clearLastGame(): void {
		this.#clear('last-game');
	}

	#name(name: string): string {
		return `${this.secure ? '__Host-' : ''}quizhub-${name}`;
	}

	#get(name: string): string | undefined {
		return this.cookies.get(this.#name(name));
	}

	#set(name: string, value: string, maxAge: number): void {
		this.cookies.set(this.#name(name), value, {
			path: '/',
			httpOnly: true,
			secure: this.secure,
			sameSite: 'lax',
			maxAge
		});
	}

	#clear(name: string): void {
		this.cookies.delete(this.#name(name), { path: '/', secure: this.secure, httpOnly: true, sameSite: 'lax' });
	}
}
