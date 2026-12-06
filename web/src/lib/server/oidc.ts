import { createHash, randomBytes } from 'node:crypto';
import { createRemoteJWKSet, errors, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import type { OidcConfig } from './config';

const SCOPES = 'openid email';
const ALGORITHMS = ['RS256'];
const RANDOM_BYTES = 32;
const TOKEN_TIMEOUT_MS = 5000;
const JWKS_TIMEOUT_MS = 5000;
const CLOCK_TOLERANCE_SECONDS = 5;
const ADMIN_GROUP = 'admin';
/** Cognito's managed sign-up page; it takes the parameters of the authorize endpoint. */
const SIGN_UP_PATH = '/signup';

export interface Tokens {
	accessToken: string;
	accessExpiresAt: number;
	/** Absent in refresh responses unless the refresh token was rotated. */
	refreshToken?: string;
	idToken?: string;
}

export interface AccessClaims {
	hostId: string;
	isAdmin: boolean;
}

export interface LoginAttempt {
	state: string;
	nonce: string;
	verifier: string;
}

/** The issuer refused the credentials; trying again cannot help. */
export class RejectedError extends Error {}
/** The issuer could not be reached; the credentials may still be fine. */
export class IssuerUnavailableError extends Error {}

export const randomToken = () => randomBytes(RANDOM_BYTES).toString('base64url');

export class OidcClient {
	readonly #config: OidcConfig;
	readonly #keys: JWTVerifyGetKey;
	readonly #now: () => number;

	constructor(config: OidcConfig, keys?: JWTVerifyGetKey, now: () => number = Date.now) {
		this.#config = config;
		this.#keys = keys ?? createRemoteJWKSet(new URL(config.jwksUrl), { timeoutDuration: JWKS_TIMEOUT_MS });
		this.#now = now;
	}

	newAttempt(): LoginAttempt {
		return { state: randomToken(), nonce: randomToken(), verifier: randomToken() };
	}

	authorizationUrl(attempt: LoginAttempt): string {
		return this.#withAttempt(new URL(this.#config.authorizeUrl), attempt);
	}

	/** The issuer's sign-up page, which ends in the same callback as signing in. */
	signUpUrl(attempt: LoginAttempt): string {
		return this.#withAttempt(new URL(SIGN_UP_PATH, this.#config.authorizeUrl), attempt);
	}

	#withAttempt(url: URL, { state, nonce, verifier }: LoginAttempt): string {
		const parameters = {
			response_type: 'code',
			client_id: this.#config.clientId,
			redirect_uri: this.#config.redirectUri,
			scope: SCOPES,
			state,
			nonce,
			code_challenge: createHash('sha256').update(verifier).digest('base64url'),
			code_challenge_method: 'S256'
		};
		for (const [name, value] of Object.entries(parameters)) url.searchParams.set(name, value);
		return url.href;
	}

	logoutUrl(): string {
		const url = new URL(this.#config.logoutUrl);
		url.searchParams.set('client_id', this.#config.clientId);
		url.searchParams.set('logout_uri', this.#config.postLogoutUri);
		return url.href;
	}

	/** Trades the code for tokens and checks both tokens, including the nonce of this attempt. */
	async signIn(code: string, attempt: LoginAttempt): Promise<Tokens & AccessClaims & { refreshToken: string; email: string }> {
		const tokens = await this.#requestTokens({
			grant_type: 'authorization_code',
			code,
			redirect_uri: this.#config.redirectUri,
			code_verifier: attempt.verifier
		});
		const { idToken, refreshToken } = tokens;
		if (!idToken || !refreshToken) throw new RejectedError('incomplete token response');
		const identity = await this.#verify(idToken, { audience: this.#config.clientId });
		if (identity.token_use !== 'id' || identity.nonce !== attempt.nonce) throw new RejectedError('wrong ID token');
		const access = await this.verifyAccessToken(tokens.accessToken);
		if (access.hostId !== identity.sub) throw new RejectedError('tokens of different users');
		return { ...tokens, ...access, refreshToken, email: typeof identity.email === 'string' ? identity.email : '' };
	}

	refresh(refreshToken: string): Promise<Tokens> {
		return this.#requestTokens({ grant_type: 'refresh_token', refresh_token: refreshToken });
	}

	/** Best effort: the local session is gone either way. */
	async revoke(refreshToken: string): Promise<void> {
		try {
			await this.#post(new URL('revoke', this.#config.tokenUrl).href, { token: refreshToken });
		} catch {
			console.warn('refresh token could not be revoked');
		}
	}

	async verifyAccessToken(token: string): Promise<AccessClaims> {
		// Cognito access tokens carry `client_id` instead of `aud`.
		const claims = await this.#verify(token, {});
		if (claims.token_use !== 'access' || claims.client_id !== this.#config.clientId || !claims.sub) {
			throw new RejectedError('wrong access token');
		}
		const groups = claims['cognito:groups'];
		return { hostId: claims.sub, isAdmin: Array.isArray(groups) && groups.includes(ADMIN_GROUP) };
	}

	async #verify(token: string, options: { audience?: string }): Promise<JWTPayload> {
		try {
			const { payload } = await jwtVerify(token, this.#keys, {
				...options,
				issuer: this.#config.issuer,
				algorithms: ALGORITHMS,
				requiredClaims: ['exp', 'sub'],
				clockTolerance: CLOCK_TOLERANCE_SECONDS,
				currentDate: new Date(this.#now())
			});
			return payload;
		} catch (error) {
			const keysUnavailable =
				!(error instanceof errors.JOSEError) ||
				error instanceof errors.JWKSTimeout ||
				error instanceof errors.JWKSInvalid ||
				error.code === errors.JOSEError.code;
			if (keysUnavailable) throw new IssuerUnavailableError('signing keys unavailable');
			throw new RejectedError(`invalid token (${error.code})`);
		}
	}

	async #requestTokens(parameters: Record<string, string>): Promise<Tokens> {
		const response = await this.#post(this.#config.tokenUrl, parameters);
		if (response.status === 400 || response.status === 401) throw new RejectedError('token request rejected');
		if (!response.ok) throw new IssuerUnavailableError(`token endpoint answered ${response.status}`);
		const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
		if (typeof body.access_token !== 'string' || typeof body.expires_in !== 'number') {
			throw new IssuerUnavailableError('invalid token response');
		}
		return {
			accessToken: body.access_token,
			accessExpiresAt: this.#now() + body.expires_in * 1000,
			refreshToken: typeof body.refresh_token === 'string' ? body.refresh_token : undefined,
			idToken: typeof body.id_token === 'string' ? body.id_token : undefined
		};
	}

	async #post(url: string, parameters: Record<string, string>): Promise<Response> {
		try {
			return await fetch(url, {
				method: 'POST',
				body: new URLSearchParams({ client_id: this.#config.clientId, ...parameters }),
				redirect: 'error',
				signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS)
			});
		} catch {
			throw new IssuerUnavailableError('issuer unreachable');
		}
	}
}
