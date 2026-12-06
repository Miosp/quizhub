import type { Cookies } from '@sveltejs/kit';
import { describe, expect, it } from 'vitest';
import { sections } from '#lib/server/admin/sections.ts';
import { readConfig } from '#lib/server/config.ts';
import { AppCookies } from '#lib/server/cookies.ts';
import { access, isForgeable, usesSession } from '#lib/server/guard.ts';
import { DEFAULT_RETURN_TO, safeReturnTo } from '#lib/server/redirects.ts';
import type { Session } from '#lib/server/session.ts';

const ORIGIN = 'https://play.test';
const HOST: Session = { id: 'id', hostId: 'host', email: '', accessToken: '', isAdmin: false };
const ADMIN: Session = { ...HOST, isAdmin: true };

describe('return target', () => {
	it('keeps paths on this site', () => {
		for (const path of ['/', '/host', '/host/quizzes/1?x=1#y', '/marketplace?q=%2F%2Fa']) expect(safeReturnTo(path)).toBe(path);
	});

	it('never leaves this site', () => {
		const hostile = [
			'https://evil.test',
			'//evil.test',
			'/\\evil.test',
			'\\\\evil.test',
			'/\t/evil.test',
			'/\n/evil.test',
			'/..//evil.test',
			'/.//evil.test',
			'/x/..//evil.test',
			'/%2e%2e//evil.test',
			'javascript:alert(1)',
			' //evil.test',
			'evil.test',
			'http:evil.test',
			'',
			null,
			undefined
		];
		for (const target of hostile) {
			const resolved = new URL(safeReturnTo(target), ORIGIN);
			expect(resolved.origin, String(target)).toBe(ORIGIN);
			expect(safeReturnTo(target), String(target)).not.toMatch(/^[\\/]{2}/);
		}
		expect(safeReturnTo('//evil.test')).toBe(DEFAULT_RETURN_TO);
	});

	it('does not loop through sign-in', () => {
		expect(safeReturnTo('/auth/login?returnTo=/host')).toBe(DEFAULT_RETURN_TO);
		expect(safeReturnTo('/x/../auth/login')).toBe(DEFAULT_RETURN_TO);
	});
});

describe('access', () => {
	it('needs a session for host pages and their API', () => {
		for (const route of ['/host', '/host/quizzes/[id]', '/api/host/games/[id]']) {
			expect(access(route, null)).toBe('sign-in');
			expect(access(route, HOST)).toBe('allow');
		}
	});

	it('needs the admin group for admin pages', () => {
		for (const route of ['/admin', '/admin/config']) {
			expect(access(route, null)).toBe('sign-in');
			expect(access(route, HOST)).toBe('forbid');
			expect(access(route, ADMIN)).toBe('allow');
		}
	});

	it('is open for players and the marketplace', () => {
		for (const route of ['/', '/join/[pin]', '/play/[gameId]', '/api/play/[gameId]', '/marketplace/[id]', '/hostess', '']) {
			expect(access(route, null)).toBe('allow');
		}
	});

	it('does not read host sessions when players poll', () => {
		expect(usesSession('/api/play/[gameId]')).toBe(false);
		expect(usesSession('/marketplace')).toBe(true);
	});
});

describe('cross-site requests', () => {
	it('are rejected unless they are safe', () => {
		for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'TRACE']) {
			expect(isForgeable(method, ORIGIN, ORIGIN)).toBe(false);
			for (const origin of [null, 'null', 'https://evil.test', 'http://play.test', `${ORIGIN}.evil.test`]) {
				expect(isForgeable(method, origin, ORIGIN)).toBe(true);
			}
		}
		expect(isForgeable('GET', null, ORIGIN)).toBe(false);
	});
});

class Jar {
	readonly values = new Map<string, string>();
	readonly options = new Map<string, Record<string, unknown>>();
	get = (name: string) => this.values.get(name);
	set = (name: string, value: string, options: Record<string, unknown>) => {
		this.values.set(name, value);
		this.options.set(name, options);
	};
	delete = (name: string) => this.values.delete(name);
}

describe('cookies', () => {
	const build = (secure = true) => {
		const jar = new Jar();
		return { jar, cookies: new AppCookies(jar as unknown as Cookies, secure) };
	};
	const LOGIN = { state: 's', nonce: 'n', verifier: 'v', returnTo: '/host/results' };

	it('are hidden from scripts and bound to this host', () => {
		const { jar, cookies } = build();
		cookies.setSession('id');
		expect(jar.options.get('__Host-quizhub-session')).toMatchObject({ path: '/', httpOnly: true, secure: true, sameSite: 'lax' });
	});

	it('work without HTTPS for local development only', () => {
		const { jar, cookies } = build(false);
		cookies.setSession('id');
		expect(jar.options.get('quizhub-session')).toMatchObject({ httpOnly: true, secure: false });
	});

	it('complete a sign-in once', () => {
		const { cookies } = build();
		cookies.setPendingLogin(LOGIN);
		expect(cookies.takePendingLogin()).toEqual(LOGIN);
		expect(cookies.takePendingLogin()).toBeNull();
	});

	it('do not trust a manipulated sign-in', () => {
		for (const value of ['nonsense', Buffer.from('null').toString('base64url'), Buffer.from('{"state":""}').toString('base64url')]) {
			const { jar, cookies } = build();
			jar.values.set('__Host-quizhub-login', value);
			expect(cookies.takePendingLogin()).toBeNull();
		}
		const { cookies } = build();
		cookies.setPendingLogin({ ...LOGIN, returnTo: '//evil.test' });
		expect(cookies.takePendingLogin()?.returnTo).toBe(DEFAULT_RETURN_TO);
	});

	it('keep the guest session and replace malformed ones', () => {
		const { jar, cookies } = build();
		const id = cookies.ensureGuest();
		expect(id).toMatch(/^[0-9a-f-]{36}$/);
		expect(cookies.ensureGuest()).toBe(id);
		jar.values.set('__Host-quizhub-guest', 'x');
		expect(cookies.guest).toBeUndefined();
		expect(cookies.ensureGuest()).not.toBe('x');
	});
});

describe('configuration', () => {
	const env = {
		ORIGIN: `${ORIGIN}/`,
		GAME_URL: 'http://game:8080/',
		LIBRARY_URL: 'http://library:8080',
		HOSTS_URL: 'http://hosts:8080',
		SESSIONS_TABLE: 'sessions',
		OIDC_ISSUER: 'https://issuer.test/pool',
		OIDC_CLIENT_ID: 'client',
		OIDC_AUTHORIZE_URL: 'https://auth.test/oauth2/authorize',
		OIDC_TOKEN_URL: 'https://auth.test/oauth2/token',
		OIDC_LOGOUT_URL: 'https://auth.test/logout'
	};

	it('derives the other addresses', () => {
		const config = readConfig(env);
		expect(config).toMatchObject({ origin: ORIGIN, secureCookies: true, gameUrl: 'http://game:8080' });
		expect(config.oidc).toMatchObject({
			jwksUrl: 'https://issuer.test/pool/.well-known/jwks.json',
			redirectUri: `${ORIGIN}/auth/callback`,
			postLogoutUri: `${ORIGIN}/`
		});
	});

	it('names what is missing', () => {
		expect(() => readConfig({ ...env, SESSIONS_TABLE: '' })).toThrow('SESSIONS_TABLE');
	});

	it('hides admin pages without settings', () => {
		const labels = (extra: Record<string, string>) => sections(readConfig({ ...env, ...extra }).admin).map(({ label }) => label);
		expect(labels({})).toEqual(['Moderation']);
		expect(labels({ APPCONFIG_APPLICATION_ID: 'a' })).toEqual(['Moderation']);
		expect(labels({ ACTIVITY_TABLE: 'activity', GAME_LOOP_ARN: 'arn' })).toEqual(['Moderation', 'Workflows', 'Activity']);
	});
});
