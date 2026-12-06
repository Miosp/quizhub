import { createHash } from 'node:crypto';
import { SignJWT, UnsecuredJWT } from 'jose';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { IssuerUnavailableError, OidcClient, RejectedError } from '#lib/server/oidc.ts';
import { matchesState } from '#lib/server/sign-in.ts';
import { HOST_ID, config, testIssuer } from './issuer.ts';

const ATTEMPT = { state: 'state', nonce: 'nonce', verifier: 'verifier' };

let issuer: Awaited<ReturnType<typeof testIssuer>>;
let client: OidcClient;

beforeAll(async () => {
	issuer = await testIssuer();
	client = new OidcClient(config, issuer.keys);
});
afterEach(() => vi.unstubAllGlobals());

function answerTokenRequests(body: unknown, status = 200) {
	const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json(body, { status }));
	vi.stubGlobal('fetch', fetch);
	return fetch;
}

async function tokenResponse(overrides: Record<string, unknown> = {}) {
	return {
		access_token: await issuer.accessToken(),
		id_token: await issuer.idToken({ nonce: ATTEMPT.nonce }),
		refresh_token: 'refresh',
		expires_in: 600,
		...overrides
	};
}

describe('authorization request', () => {
	it('carries state, nonce and an S256 challenge, but not the verifier', () => {
		const attempt = client.newAttempt();
		const url = new URL(client.authorizationUrl(attempt));
		expect(url.origin + url.pathname).toBe(config.authorizeUrl);
		expect(Object.fromEntries(url.searchParams)).toEqual({
			response_type: 'code',
			client_id: 'client',
			redirect_uri: config.redirectUri,
			scope: 'openid email',
			state: attempt.state,
			nonce: attempt.nonce,
			code_challenge: createHash('sha256').update(attempt.verifier).digest('base64url'),
			code_challenge_method: 'S256'
		});
		expect(url.href).not.toContain(attempt.verifier);
	});

	it('can start on the sign-up page of the same issuer, with the same parameters', () => {
		const attempt = client.newAttempt();
		const signUp = new URL(client.signUpUrl(attempt));
		const signIn = new URL(client.authorizationUrl(attempt));
		expect(signUp.origin + signUp.pathname).toBe('https://auth.test/signup');
		expect(Object.fromEntries(signUp.searchParams)).toEqual(Object.fromEntries(signIn.searchParams));
		expect(signUp.href).not.toContain(attempt.verifier);
	});

	it('is different every time', () => {
		const [first, second] = [client.newAttempt(), client.newAttempt()];
		expect(new Set([...Object.values(first), ...Object.values(second)]).size).toBe(6);
	});
});

describe('state', () => {
	it('has to match', () => {
		expect(matchesState(ATTEMPT, 'state')).toBe(true);
		for (const state of ['other', 'stat', 'state2', '', null]) expect(matchesState(ATTEMPT, state)).toBe(false);
	});
});

describe('sign-in', () => {
	it('exchanges the code with the verifier', async () => {
		const fetch = answerTokenRequests(await tokenResponse());
		const result = await client.signIn('code', ATTEMPT);
		expect(result).toMatchObject({ hostId: HOST_ID, isAdmin: false, email: 'host@example.com', refreshToken: 'refresh' });
		const body = fetch.mock.calls[0]?.[1].body as URLSearchParams;
		expect(Object.fromEntries(body)).toEqual({
			client_id: 'client',
			grant_type: 'authorization_code',
			code: 'code',
			redirect_uri: config.redirectUri,
			code_verifier: 'verifier'
		});
	});

	it('rejects ID tokens of another attempt, client, issuer, kind or user', async () => {
		const wrong = [
			{ nonce: 'other' },
			{ nonce: undefined },
			{ nonce: ATTEMPT.nonce, aud: 'other' },
			{ nonce: ATTEMPT.nonce, iss: 'https://evil.test' },
			{ nonce: ATTEMPT.nonce, token_use: 'access' },
			{ nonce: ATTEMPT.nonce, exp: 1 },
			{ nonce: ATTEMPT.nonce, sub: 'someone-else' }
		];
		for (const claims of wrong) {
			answerTokenRequests(await tokenResponse({ id_token: await issuer.idToken(claims) }));
			await expect(client.signIn('code', ATTEMPT), JSON.stringify(claims)).rejects.toBeInstanceOf(RejectedError);
		}
	});

	it('rejects responses without ID or refresh token', async () => {
		for (const missing of [{ id_token: undefined }, { refresh_token: undefined }]) {
			answerTokenRequests(await tokenResponse(missing));
			await expect(client.signIn('code', ATTEMPT)).rejects.toBeInstanceOf(RejectedError);
		}
	});

	it('tells rejection from unavailability', async () => {
		answerTokenRequests({ error: 'invalid_grant' }, 400);
		await expect(client.signIn('code', ATTEMPT)).rejects.toBeInstanceOf(RejectedError);
		answerTokenRequests({}, 500);
		await expect(client.signIn('code', ATTEMPT)).rejects.toBeInstanceOf(IssuerUnavailableError);
		vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('fetch failed')));
		await expect(client.refresh('token')).rejects.toBeInstanceOf(IssuerUnavailableError);
	});
});

describe('access token', () => {
	it('grants admin access only through the admin group', async () => {
		const isAdmin = async (groups: unknown) =>
			(await client.verifyAccessToken(await issuer.accessToken({ 'cognito:groups': groups }))).isAdmin;
		expect(await isAdmin(['admin'])).toBe(true);
		expect(await isAdmin(['host', 'administrators'])).toBe(false);
		expect(await isAdmin('admin')).toBe(false);
		expect(await isAdmin(undefined)).toBe(false);
	});

	it('is rejected with a foreign signature, or none', async () => {
		const unsigned = new UnsecuredJWT({ token_use: 'access', client_id: 'client', 'cognito:groups': ['admin'] })
			.setIssuer(config.issuer)
			.setSubject(HOST_ID)
			.setExpirationTime('1h')
			.encode();
		const symmetric = await new SignJWT({ token_use: 'access', client_id: 'client' })
			.setProtectedHeader({ alg: 'HS256', kid: 'key-1' })
			.setIssuer(config.issuer)
			.setSubject(HOST_ID)
			.setExpirationTime('1h')
			.sign(new Uint8Array(32));
		for (const token of [await issuer.forgedAccessToken(), unsigned, symmetric, 'nonsense', '']) {
			await expect(client.verifyAccessToken(token)).rejects.toBeInstanceOf(RejectedError);
		}
	});

	it('is rejected for another client, issuer or use, or when expired', async () => {
		for (const claims of [{ client_id: 'other' }, { iss: 'https://evil.test' }, { token_use: 'id' }, { exp: 1 }, { exp: undefined }, { sub: undefined }]) {
			const token = await issuer.accessToken(claims);
			await expect(client.verifyAccessToken(token), JSON.stringify(claims)).rejects.toBeInstanceOf(RejectedError);
		}
	});

	it('is neither accepted nor rejected while the keys are unavailable', async () => {
		vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('fetch failed')));
		const remote = new OidcClient(config);
		await expect(remote.verifyAccessToken(await issuer.accessToken())).rejects.toBeInstanceOf(IssuerUnavailableError);
		vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 500 })));
		await expect(remote.verifyAccessToken(await issuer.accessToken())).rejects.toBeInstanceOf(IssuerUnavailableError);
	});
});

it('logs out to the start page', () => {
	expect(client.logoutUrl()).toBe('https://auth.test/logout?client_id=client&logout_uri=https%3A%2F%2Fplay.test%2F');
});
