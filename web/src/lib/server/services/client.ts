const UNAVAILABLE = 503;
const BAD_GATEWAY = 502;
const GATEWAY_TIMEOUT = 504;
const NOT_FOUND = 404;
/** The response came from something in front of the service, so it may have processed the request. */
const UNKNOWN_CODE = 'unknown';
export const READ_TIMEOUT_MS = 4000;
export const WRITE_TIMEOUT_MS = 10_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Failed call to a service, with the service's stable error code. */
export class ServiceError extends Error {
	constructor(
		readonly status: number,
		readonly code: string,
		message: string,
		/** The request may have been processed although no response arrived. */
		readonly outcomeUnknown = false
	) {
		super(message);
		this.name = 'ServiceError';
	}

	get isUnavailable(): boolean {
		return this.status === UNAVAILABLE;
	}
}

export interface CallOptions {
	method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
	token?: string;
	guestId?: string;
	body?: unknown;
	timeoutMs?: number;
}

/** Guards paths against traversal: every ID in the service APIs is a UUID. */
export function uuid(id: string): string {
	if (!UUID.test(id)) throw new ServiceError(NOT_FOUND, 'not_found', 'not found');
	return id;
}

export async function call<T>(baseUrl: string, path: string, options: CallOptions = {}): Promise<T> {
	const { method = 'GET', token, guestId, body } = options;
	const timeoutMs = options.timeoutMs ?? (method === 'GET' ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS);
	const headers: Record<string, string> = { accept: 'application/json' };
	if (token) headers.authorization = `Bearer ${token}`;
	if (guestId) headers['x-guest-session'] = guestId;
	if (body !== undefined) headers['content-type'] = 'application/json';

	let response: Response;
	let text: string;
	try {
		response = await fetch(baseUrl + path, {
			method,
			headers,
			body: body === undefined ? undefined : JSON.stringify(body),
			redirect: 'error',
			signal: AbortSignal.timeout(timeoutMs)
		});
		text = await response.text();
	} catch {
		throw new ServiceError(UNAVAILABLE, 'unreachable', 'a service did not respond in time', method !== 'GET');
	}
	const content = parse(text);
	if (!response.ok) throw failure(response.status, content, method);
	return content as T;
}

function parse(text: string): unknown {
	try {
		return text === '' ? undefined : JSON.parse(text);
	} catch {
		return undefined;
	}
}

function failure(status: number, content: unknown, method: string): ServiceError {
	const { error, message } = (content ?? {}) as { error?: unknown; message?: unknown };
	const code = typeof error === 'string' ? error : UNKNOWN_CODE;
	// Proxies between the services answer 502 and 504 for the same situation.
	if (status === BAD_GATEWAY || status === GATEWAY_TIMEOUT) {
		return new ServiceError(UNAVAILABLE, code, 'a service is unavailable', method !== 'GET');
	}
	const outcomeUnknown = status === UNAVAILABLE && code === UNKNOWN_CODE && method !== 'GET';
	return new ServiceError(status, code, typeof message === 'string' ? message : `request failed (${status})`, outcomeUnknown);
}
