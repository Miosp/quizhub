import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from 'jose';
import type { OidcConfig } from '#lib/server/config.ts';

const ALGORITHM = 'RS256';
const KEY_ID = 'key-1';

export const HOST_ID = '11111111-1111-4111-8111-111111111111';
export const config: OidcConfig = {
	issuer: 'https://issuer.test/pool',
	clientId: 'client',
	authorizeUrl: 'https://auth.test/oauth2/authorize',
	tokenUrl: 'https://auth.test/oauth2/token',
	logoutUrl: 'https://auth.test/logout',
	jwksUrl: 'https://issuer.test/pool/.well-known/jwks.json',
	redirectUri: 'https://play.test/auth/callback',
	postLogoutUri: 'https://play.test/'
};

/** Signing keys of an issuer, and tokens that differ from valid ones only in the given claims. */
export async function testIssuer() {
	const own = await generateKeyPair(ALGORITHM);
	const foreign = await generateKeyPair(ALGORITHM);
	const keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(own.publicKey)), kid: KEY_ID, alg: ALGORITHM }] });

	const sign = (claims: Record<string, unknown>, key = own.privateKey) => {
		const now = Math.floor(Date.now() / 1000);
		return new SignJWT({ iss: config.issuer, sub: HOST_ID, exp: now + 600, iat: now, ...claims })
			.setProtectedHeader({ alg: ALGORITHM, kid: KEY_ID })
			.sign(key);
	};
	return {
		keys,
		accessToken: (claims: Record<string, unknown> = {}) =>
			sign({ token_use: 'access', client_id: config.clientId, ...claims }),
		idToken: (claims: Record<string, unknown> = {}) =>
			sign({ token_use: 'id', aud: config.clientId, email: 'host@example.com', ...claims }),
		forgedAccessToken: () =>
			sign({ token_use: 'access', client_id: config.clientId, 'cognito:groups': ['admin'] }, foreign.privateKey)
	};
}
