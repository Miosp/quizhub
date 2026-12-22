import { refreshAll } from '$app/navigation';
import type { Panel } from './panel';
import type { Deferred, Loaded } from './types';

const PROBE_TIMEOUT_MS = 3000;
/** Longer than any read takes on the server; a stream cut off on the way never settles. */
export const IN_FLIGHT_LIMIT_MS = 10_000;
const CHECK_MS = 1000;
/** Data younger than this is not loaded again when the user comes back to the window. */
const FRESH_MS = 5000;
const LIMIT_MS = 60 * 60_000;
/** For pages that read Aurora, which cannot pause while they do. */
export const DATABASE_LIMIT_MS = 10 * 60_000;
/** An interval for pages that are only loaded again when the user comes back to the window. */
export const ON_RETURN = Infinity;

// Shared, so that a refresh by a form or a button also counts for the timer.
let refreshedAt = 0;
let refreshing = 0;

/** The development server has no health check and answers 404, which is an answer too. */
async function webAnswers(): Promise<boolean> {
	try {
		const { status } = await fetch('/health', { cache: 'no-store', signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
		return status < 500;
	} catch {
		return false;
	}
}

/**
 * Loads the data of the page again and tells whether it did. SvelteKit replaces the page with an error when the
 * request for the data fails, so without a connection the page is left as it is.
 */
export async function safeRefresh(): Promise<boolean> {
	refreshing++;
	try {
		if (!(await webAnswers())) return false;
		await refreshAll();
		return true;
	} finally {
		refreshing--;
		refreshedAt = Date.now();
	}
}

/**
 * Follows changes in the background: loads the data of the page again every `interval()` ms, and when the user comes
 * back to the window. Null means that there is nothing to wait for. Hidden tabs do not refresh, nor do pages that
 * nobody has touched for `limitMs`. Call it while the component initialises.
 */
export function autoRefresh(interval: () => number | null, limitMs = LIMIT_MS): void {
	$effect(() => {
		let usedAt = Date.now();
		refreshedAt = usedAt;

		const refreshIfOlderThan = (ageMs: number) => {
			if (refreshing > 0 || document.hidden || Date.now() - refreshedAt < ageMs) return;
			void safeRefresh();
		};
		const used = () => {
			usedAt = Date.now();
		};
		const returned = () => {
			used();
			if (interval() !== null) refreshIfOlderThan(FRESH_MS);
		};
		const timer = setInterval(() => {
			if (Date.now() - usedAt < limitMs) refreshIfOlderThan(interval() ?? Infinity);
		}, CHECK_MS);

		const listeners = new AbortController();
		const { signal } = listeners;
		// Focus as well, because a window next to another one is never hidden.
		window.addEventListener('focus', returned, { signal });
		document.addEventListener('visibilitychange', returned, { signal });
		window.addEventListener('pointerdown', used, { signal });
		window.addEventListener('keydown', used, { signal });
		return () => {
			clearInterval(timer);
			listeners.abort();
		};
	});
}

/** Page data that arrives later, for deciding on it in scripts. The last data stays while newer data is on its way. */
export class Latest<T> {
	data = $state.raw<T>();
	loading = $state(true);

	constructor(source: () => Deferred<T> | Promise<Panel<T>>) {
		$effect(() => {
			const from = source();
			const arrival: Promise<Loaded<T> | Panel<T>> = 'later' in from ? from.later : Promise.resolve(from);
			let outdated = false;
			const settle = (result?: Loaded<T> | Panel<T>) => {
				if (outdated) return;
				this.loading = false;
				if (result?.state === 'ready') this.data = result.data;
			};
			this.loading = true;
			arrival.then(settle, () => settle());
			const limit = setTimeout(() => settle(), IN_FLIGHT_LIMIT_MS);
			return () => {
				outdated = true;
				clearTimeout(limit);
			};
		});
	}
}
