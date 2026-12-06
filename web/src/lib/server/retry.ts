import { ServiceError } from './services/client';

export interface RetryOptions {
	attempts: number;
	baseMs: number;
	capMs: number;
	/** No attempt starts later than this, so that the browser gets an answer before CloudFront gives up. */
	budgetMs: number;
	sleep?: (ms: number) => Promise<void>;
	random?: () => number;
	now?: () => number;
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Join conflicts during a join storm clear up quickly, so retries spread over a few seconds. */
export const JOIN_RETRY: RetryOptions = { attempts: 8, baseMs: 100, capMs: 1500, budgetMs: 12_000 };
/** Covers most of the time a paused database needs to resume. */
export const WRITE_RETRY: RetryOptions = { attempts: 6, baseMs: 1000, capMs: 5000, budgetMs: 18_000 };

/** Retries with full jitter while the service is unavailable. Only for idempotent operations. */
export async function retryUnavailable<T>(options: RetryOptions, operation: () => Promise<T>): Promise<T> {
	const { attempts, baseMs, capMs, budgetMs, sleep = wait, random = Math.random, now = Date.now } = options;
	const deadline = now() + budgetMs;
	for (let attempt = 1; ; attempt++) {
		try {
			return await operation();
		} catch (error) {
			if (!(error instanceof ServiceError) || !error.isUnavailable) throw error;
			const delay = random() * Math.min(capMs, baseMs * 2 ** (attempt - 1));
			// Repeating the operation is safe, so it does not matter whether the last attempt arrived.
			if (attempt >= attempts || now() + delay > deadline) throw new ServiceError(error.status, error.code, error.message);
			await sleep(delay);
		}
	}
}
