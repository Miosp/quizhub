/**
 * Runs everything locally: databases, migrations, services, a fake issuer and the web app.
 *
 *   npm run local               development server
 *   npm run local -- --built    production build
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { resolve } from 'node:path';
import { TABLES, createTables } from './tables.ts';

const WEB = resolve(import.meta.dirname, '..');
const SERVICES = resolve(process.env.QUIZHUB_SERVICES_DIR ?? resolve(WEB, '../services'));
const DYNAMODB = process.env.DYNAMODB_ENDPOINT ?? 'http://localhost:8000';
const POSTGRES = process.env.POSTGRES_URL ?? 'postgres://quizhub:quizhub@localhost:5433';
const PORTS = { web: Number(process.env.WEB_PORT ?? 3000), game: 8081, library: 8082, hosts: 8083, issuer: 9000 };
const CLIENT_ID = 'quizhub-local';
const READY_TIMEOUT_MS = 60_000;
const METADATA_BYTES = 64 * 1024 * 1024;
const READY_POLL_MS = 300;

const url = (service: keyof typeof PORTS) => `http://localhost:${PORTS[service]}`;

const common = {
	...process.env,
	AWS_REGION: 'eu-central-1',
	AWS_ACCESS_KEY_ID: 'local',
	AWS_SECRET_ACCESS_KEY: 'local',
	// Every AWS client talks to DynamoDB Local, so nothing here can reach a real account.
	AWS_ENDPOINT_URL: DYNAMODB,
	AWS_EC2_METADATA_DISABLED: 'true',
	OIDC_ISSUER: url('issuer'),
	OIDC_JWKS_URL: `${url('issuer')}/.well-known/jwks.json`,
	OIDC_CLIENT_ID: CLIENT_ID,
	GAME_URL: url('game'),
	LIBRARY_URL: url('library'),
	HOSTS_URL: url('hosts'),
	GAME_TABLE: TABLES.game,
	ORIGIN: url('web')
};
for (const name of ['AWS_PROFILE', 'AWS_SESSION_TOKEN', 'EVENT_BUS_NAME', 'LIBRARY_QUEUE_URL', 'PUBLISH_STATE_MACHINE_ARN']) {
	delete (common as Record<string, string | undefined>)[name];
}

const children: ChildProcess[] = [];

function step(command: string, args: string[], env: NodeJS.ProcessEnv = common, cwd = WEB) {
	const { status } = spawnSync(command, args, { cwd, env, stdio: 'inherit' });
	if (status !== 0) fail(`${command} ${args.join(' ')} failed`);
}

function start(name: string, command: string, args: string[], env: NodeJS.ProcessEnv) {
	const child = spawn(command, args, { cwd: WEB, env, stdio: ['ignore', 'inherit', 'inherit'] });
	child.on('exit', (code) => {
		if (!stopping) fail(`${name} exited with ${code}`);
	});
	children.push(child);
}

let stopping = false;

function stop() {
	stopping = true;
	// The databases keep running, as other work may use them.
	for (const child of children) child.kill('SIGINT');
}

function fail(message: string): never {
	console.error(message);
	stop();
	process.exit(1);
}

async function ready(target: string) {
	const deadline = Date.now() + READY_TIMEOUT_MS;
	while (Date.now() < deadline) {
		const response = await fetch(target).catch(() => null);
		if (response?.ok) return;
		await new Promise((resume) => setTimeout(resume, READY_POLL_MS));
	}
	fail(`${target} is not ready`);
}

process.on('SIGINT', stop);
process.on('SIGTERM', stop);

if (!process.env.QUIZHUB_SKIP_COMPOSE) step('docker', ['compose', '-f', `${SERVICES}/compose.yaml`, 'up', '-d', '--wait']);
await createTables(DYNAMODB);
step('cargo', ['build', '--bins'], process.env, SERVICES);
const metadata = spawnSync('cargo', ['metadata', '--format-version', '1', '--no-deps'], { cwd: SERVICES, encoding: 'utf8', maxBuffer: METADATA_BYTES });
const binaries = `${JSON.parse(metadata.stdout).target_directory}/debug`;
step(`${binaries}/migrate`, [], { ...common, ADMIN_DATABASE_URL: `${POSTGRES}/postgres` });

start('issuer', 'node', ['dev/issuer.ts'], { ...common, ISSUER_PORT: String(PORTS.issuer) });
await ready(common.OIDC_JWKS_URL);
for (const service of ['game', 'library', 'hosts'] as const) {
	start(service, `${binaries}/${service}`, [], {
		...common,
		PORT: String(PORTS[service]),
		DATABASE_URL: `${POSTGRES}/${service}`,
		RUST_LOG: process.env.RUST_LOG ?? 'warn'
	});
}
await Promise.all([url('game'), url('library'), url('hosts')].map((base) => ready(`${base}/ready`)));

const web = {
	...common,
	PORT: String(PORTS.web),
	SESSIONS_TABLE: TABLES.sessions,
	ACTIVITY_TABLE: TABLES.activity,
	OIDC_AUTHORIZE_URL: `${url('issuer')}/oauth2/authorize`,
	OIDC_TOKEN_URL: `${url('issuer')}/oauth2/token`,
	OIDC_LOGOUT_URL: `${url('issuer')}/logout`
};
if (process.argv.includes('--built')) {
	step('npm', ['run', 'build']);
	start('web', 'node', ['server.js'], web);
} else {
	start('web', 'npx', ['vite', 'dev', '--port', String(PORTS.web), '--strictPort'], web);
}
await ready(`${url('web')}/`);
console.log(`QuizHub runs at ${url('web')}. Sign in as host or admin.`);
