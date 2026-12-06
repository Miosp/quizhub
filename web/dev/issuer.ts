/** Fake OpenID Connect issuer for local development. Anyone can sign in as anyone: never expose it. */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';

const PORT = Number(process.env.ISSUER_PORT ?? 9000);
const HOST = '127.0.0.1';
const ISSUER = `http://localhost:${PORT}`;
const CLIENT_ID = process.env.OIDC_CLIENT_ID ?? 'quizhub-local';
const ORIGIN = process.env.ORIGIN ?? 'http://localhost:3000';
const ACCESS_TOKEN_SECONDS = Number(process.env.ACCESS_TOKEN_SECONDS ?? 3600);
const ALGORITHM = 'RS256';

interface User {
	sub: string;
	email: string;
	groups: string[];
}

const USERS: Record<string, User> = {
	host: { sub: '11111111-1111-4111-8111-111111111111', email: 'host@example.com', groups: [] },
	admin: { sub: '22222222-2222-4222-8222-222222222222', email: 'admin@example.com', groups: ['admin'] }
};

interface Grant {
	user: User;
	nonce: string;
	challenge: string;
}

const grants = new Map<string, Grant>();
const refreshTokens = new Map<string, User>();

const keyId = randomUUID();
const { publicKey, privateKey } = await generateKeyPair(ALGORITHM);
const jwks = { keys: [{ ...(await exportJWK(publicKey)), kid: keyId, alg: ALGORITHM, use: 'sig' }] };

function sign(claims: Record<string, unknown>, user: User, seconds: number): Promise<string> {
	return new SignJWT(claims)
		.setProtectedHeader({ alg: ALGORITHM, kid: keyId })
		.setIssuer(ISSUER)
		.setSubject(user.sub)
		.setIssuedAt()
		.setExpirationTime(`${seconds} seconds`)
		.sign(privateKey);
}

async function tokens(user: User) {
	const groups = user.groups.length > 0 ? { 'cognito:groups': user.groups } : {};
	return {
		access_token: await sign({ token_use: 'access', client_id: CLIENT_ID, ...groups }, user, ACCESS_TOKEN_SECONDS),
		expires_in: ACCESS_TOKEN_SECONDS,
		token_type: 'Bearer'
	};
}

function reply(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
	const html = typeof body === 'string';
	response.writeHead(status, { 'content-type': html ? 'text/html; charset=utf-8' : 'application/json', ...headers });
	response.end(html ? body : JSON.stringify(body));
}

async function formOf(request: IncomingMessage): Promise<URLSearchParams> {
	let body = '';
	for await (const chunk of request) body += chunk;
	return new URLSearchParams(body);
}

function authorize(url: URL, response: ServerResponse) {
	const query = url.searchParams;
	const valid =
		query.get('client_id') === CLIENT_ID &&
		query.get('redirect_uri') === `${ORIGIN}/auth/callback` &&
		query.get('response_type') === 'code' &&
		query.get('code_challenge_method') === 'S256' &&
		query.get('code_challenge');
	if (!valid) return reply(response, 400, 'Invalid authorization request');

	const user = USERS[query.get('user') ?? ''];
	if (!user) {
		const links = Object.keys(USERS).map((name) => {
			const target = new URL(url);
			target.searchParams.set('user', name);
			return `<p><a href="${target.search.replaceAll('&', '&amp;')}">Sign in as ${name}</a></p>`;
		});
		return reply(response, 200, `<!doctype html><title>Local sign-in</title><h1>Local sign-in</h1>${links.join('')}`);
	}
	const code = randomBytes(16).toString('hex');
	grants.set(code, { user, nonce: query.get('nonce') ?? '', challenge: query.get('code_challenge') ?? '' });
	const target = new URL(`${ORIGIN}/auth/callback`);
	target.searchParams.set('code', code);
	target.searchParams.set('state', query.get('state') ?? '');
	reply(response, 302, '', { location: target.href });
}

async function token(request: IncomingMessage, response: ServerResponse) {
	const form = await formOf(request);
	if (form.get('client_id') !== CLIENT_ID) return reply(response, 400, { error: 'invalid_client' });
	if (form.get('grant_type') === 'refresh_token') {
		const user = refreshTokens.get(form.get('refresh_token') ?? '');
		return user ? reply(response, 200, await tokens(user)) : reply(response, 400, { error: 'invalid_grant' });
	}
	const code = form.get('code') ?? '';
	const grant = grants.get(code);
	grants.delete(code);
	const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
	if (!grant || grant.challenge !== challenge) return reply(response, 400, { error: 'invalid_grant' });
	const refreshToken = randomBytes(32).toString('hex');
	refreshTokens.set(refreshToken, grant.user);
	const idClaims = { token_use: 'id', aud: CLIENT_ID, nonce: grant.nonce, email: grant.user.email };
	reply(response, 200, {
		...(await tokens(grant.user)),
		id_token: await sign(idClaims, grant.user, ACCESS_TOKEN_SECONDS),
		refresh_token: refreshToken
	});
}

createServer(async (request, response) => {
	const url = new URL(request.url ?? '/', ISSUER);
	switch (url.pathname) {
		case '/.well-known/jwks.json':
			return reply(response, 200, jwks);
		case '/oauth2/authorize':
		case '/signup':
			return authorize(url, response);
		case '/oauth2/token':
			return token(request, response);
		case '/oauth2/revoke':
			refreshTokens.delete((await formOf(request)).get('token') ?? '');
			return reply(response, 200, {});
		case '/logout':
			if (url.searchParams.get('logout_uri') !== `${ORIGIN}/`) return reply(response, 400, 'Invalid logout_uri');
			return reply(response, 302, '', { location: `${ORIGIN}/` });
		default:
			return reply(response, 404, 'Not found');
	}
}).listen(PORT, HOST, () => console.log(`fake issuer at ${ISSUER}`));
