import { createServer } from 'node:http';
import { handler } from './build/handler.js';

const DEFAULT_PORT = 3000;
/** How long requests are still served after SIGTERM while the load balancer notices the failing health check. */
const DRAIN_MS = 25_000;
/** Ends slow requests before ECS kills the task 45 s after SIGTERM. */
const FORCE_EXIT_MS = 15_000;
/** Longer than the 60 s idle timeout of the load balancer, which otherwise reuses connections that are closing. */
const KEEP_ALIVE_MS = 65_000;
const HEADERS_TIMEOUT_MS = 70_000;

/** Set here rather than in the app, so that error pages and static files have them too. */
const SECURITY_HEADERS = {
	'x-content-type-options': 'nosniff',
	'x-frame-options': 'DENY',
	'referrer-policy': 'same-origin',
	'cross-origin-opener-policy': 'same-origin',
	'cross-origin-resource-policy': 'same-origin',
	'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=()',
	// Static files replace it; for everything else it also keeps CloudFront from caching errors.
	'cache-control': 'private, no-store',
	...(process.env.ORIGIN?.startsWith('https:') && { 'strict-transport-security': 'max-age=31536000; includeSubDomains' })
};

let draining = false;

const server = createServer((request, response) => {
	for (const [name, value] of Object.entries(SECURITY_HEADERS)) response.setHeader(name, value);
	if (draining) response.setHeader('connection', 'close');
	if (request.url === '/health') {
		response.writeHead(draining ? 503 : 200, { 'content-type': 'text/plain' });
		response.end(draining ? 'draining' : 'ok');
		return;
	}
	handler(request, response, () => {
		response.statusCode = 404;
		response.end();
	});
});
server.keepAliveTimeout = KEEP_ALIVE_MS;
server.headersTimeout = HEADERS_TIMEOUT_MS;

function stop() {
	server.close(() => process.exit(0));
	server.closeIdleConnections();
	setTimeout(() => process.exit(1), FORCE_EXIT_MS).unref();
}

process.on('SIGTERM', () => {
	if (draining) return;
	draining = true;
	console.log('draining');
	setTimeout(stop, DRAIN_MS);
});
process.on('SIGINT', stop);

const port = Number(process.env.PORT ?? DEFAULT_PORT);
server.listen(port, '0.0.0.0', () => console.log(`listening on port ${port}`));
