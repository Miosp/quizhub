import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import type { Cookies } from '@sveltejs/kit';
import { AWS_CLIENT_OPTIONS } from './aws';
import { readConfig } from './config';
import { AppCookies } from './cookies';
import { FeatureFlags } from './feature-flags';
import { detectIdentity } from './identity';
import { OidcClient } from './oidc';
import { GameService } from './services/game';
import { HostsService } from './services/hosts';
import { LibraryService } from './services/library';
import { SessionManager } from './session';
import { DynamoSessionStore } from './session-store';

async function createApp() {
	const config = readConfig(process.env);
	const dynamo = new DynamoDBClient(AWS_CLIENT_OPTIONS);
	const oidc = new OidcClient(config.oidc);
	return {
		config,
		dynamo,
		oidc,
		sessions: new SessionManager(new DynamoSessionStore(dynamo, config.sessionsTable), oidc),
		game: new GameService(config.gameUrl),
		library: new LibraryService(config.libraryUrl),
		hosts: new HostsService(config.hostsUrl),
		features: new FeatureFlags(config.appConfigUrl),
		identity: await detectIdentity(),
		cookies: (cookies: Cookies) => new AppCookies(cookies, config.secureCookies)
	};
}

export let app: Awaited<ReturnType<typeof createApp>>;

/** Called once at startup; the build must not need the environment. */
export async function initApp(): Promise<void> {
	app = await createApp();
}
