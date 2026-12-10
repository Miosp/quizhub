export interface Config {
	origin: string;
	secureCookies: boolean;
	gameUrl: string;
	libraryUrl: string;
	hostsUrl: string;
	sessionsTable: string;
	/** Configurations of the AppConfig agent sidecar; absent where none runs. */
	appConfigUrl?: string;
	oidc: OidcConfig;
	admin: AdminConfig;
}

export interface OidcConfig {
	issuer: string;
	clientId: string;
	authorizeUrl: string;
	tokenUrl: string;
	logoutUrl: string;
	jwksUrl: string;
	redirectUri: string;
	postLogoutUri: string;
}

/** Absent values hide the admin panel that needs them. */
export interface AdminConfig {
	activityTable?: string;
	ecsCluster?: string;
	appConfigApplication?: string;
	appConfigEnvironment?: string;
	gameLoopArn?: string;
	publishStateMachineArn?: string;
	auroraCluster?: string;
	backupVault?: string;
}

type Environment = Record<string, string | undefined>;

export function readConfig(env: Environment): Config {
	const required = (name: string): string => {
		const value = env[name];
		if (!value) throw new Error(`environment variable ${name} is not set`);
		return value;
	};
	const optional = (name: string): string | undefined => env[name] || undefined;
	const baseUrl = (name: string) => required(name).replace(/\/+$/, '');

	const origin = new URL(required('ORIGIN')).origin;
	const issuer = baseUrl('OIDC_ISSUER');
	return {
		origin,
		secureCookies: origin.startsWith('https://'),
		gameUrl: baseUrl('GAME_URL'),
		libraryUrl: baseUrl('LIBRARY_URL'),
		hostsUrl: baseUrl('HOSTS_URL'),
		sessionsTable: required('SESSIONS_TABLE'),
		appConfigUrl: optional('APPCONFIG_URL'),
		oidc: {
			issuer,
			clientId: required('OIDC_CLIENT_ID'),
			authorizeUrl: required('OIDC_AUTHORIZE_URL'),
			tokenUrl: required('OIDC_TOKEN_URL'),
			logoutUrl: required('OIDC_LOGOUT_URL'),
			jwksUrl: optional('OIDC_JWKS_URL') ?? `${issuer}/.well-known/jwks.json`,
			redirectUri: `${origin}/auth/callback`,
			postLogoutUri: `${origin}/`
		},
		admin: {
			activityTable: optional('ACTIVITY_TABLE'),
			ecsCluster: optional('ECS_CLUSTER'),
			appConfigApplication: optional('APPCONFIG_APPLICATION_ID'),
			appConfigEnvironment: optional('APPCONFIG_ENVIRONMENT_ID'),
			gameLoopArn: optional('GAME_LOOP_ARN'),
			publishStateMachineArn: optional('PUBLISH_STATE_MACHINE_ARN'),
			auroraCluster: optional('AURORA_CLUSTER_ID'),
			backupVault: optional('BACKUP_VAULT_NAME')
		}
	};
}
