import { ServerClock } from './clock';
import type { GameView } from './types';

const REQUEST_TIMEOUT_MS = 5000;
const MAX_BACKOFF_MS = 8000;
/** Keeps a whole audience from polling in step. */
const JITTER = 0.2;
/** A single lost request on a weak network is not worth a message. */
const FAILURES_BEFORE_NOTICE = 2;

export type PollEnd = 'gone' | 'signed-out';

export function nextDelay(intervalMs: number, failures: number, random: () => number = Math.random): number {
	const backoff = Math.min(MAX_BACKOFF_MS, intervalMs * 2 ** failures);
	return backoff * (1 - JITTER + 2 * JITTER * random());
}

/** Polls a game view and keeps the time that is left in the current phase. */
export class GamePoller<T extends { game: GameView }> {
	state = $state.raw() as T;
	failures = $state(0);
	ended = $state<PollEnd | null>(null);
	remainingMs = $state<number | null>(null);
	server = $state.raw<{ zone: string; task: string } | null>(null);
	/** Longest remaining time seen in this phase, as the full length of the countdown. */
	phaseMs = $state(0);

	readonly #url: string;
	readonly #interval: (state: T) => number;
	readonly #clock = new ServerClock();
	#timer: ReturnType<typeof setTimeout> | undefined;
	#frame = 0;
	#running = false;
	#busy = false;
	#again = false;
	#phaseKey = '';
	#expiredKey = '';

	constructor(url: string, initial: T, interval: (state: T) => number) {
		this.#url = url;
		this.#interval = interval;
		this.state = initial;
	}

	get reconnecting(): boolean {
		return this.failures >= FAILURES_BEFORE_NOTICE;
	}

	start(): () => void {
		this.#running = true;
		const wake = () => {
			if (document.visibilityState === 'visible') this.refresh();
		};
		document.addEventListener('visibilitychange', wake);
		window.addEventListener('online', wake);
		// Every frame, so that the countdown moves smoothly instead of in steps.
		const frame = () => {
			this.#tick();
			this.#frame = requestAnimationFrame(frame);
		};
		this.#frame = requestAnimationFrame(frame);
		this.refresh();
		return () => {
			this.#running = false;
			clearTimeout(this.#timer);
			cancelAnimationFrame(this.#frame);
			document.removeEventListener('visibilitychange', wake);
			window.removeEventListener('online', wake);
		};
	}

	/** Polls right away. */
	refresh(): void {
		if (!this.#running || this.ended) return;
		if (this.#busy) {
			this.#again = true;
			return;
		}
		clearTimeout(this.#timer);
		void this.#poll();
	}

	async #poll(): Promise<void> {
		this.#busy = true;
		this.#again = false;
		const sentAt = performance.now();
		try {
			const response = await fetch(this.#url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
			const receivedAt = performance.now();
			if (response.ok) {
				const state = (await response.json()) as T;
				this.#clock.sample(state.game.serverTime, sentAt, receivedAt);
				this.state = state;
				this.server = {
					zone: response.headers.get('x-az') ?? '',
					task: response.headers.get('x-task') ?? ''
				};
				this.failures = 0;
				this.#tick();
			} else if (response.status === 404 || response.status === 403) {
				this.ended = 'gone';
			} else if (response.status === 401) {
				this.ended = 'signed-out';
			} else {
				this.failures++;
			}
		} catch {
			this.failures++;
		}
		this.#busy = false;
		this.#schedule();
	}

	#schedule(): void {
		const { phase } = this.state.game;
		const over = this.failures === 0 && (phase === 'finished' || phase === 'aborted');
		if (!this.#running || this.ended || over) return;
		if (this.#again && this.failures === 0) return this.refresh();
		this.#timer = setTimeout(() => this.refresh(), nextDelay(this.#interval(this.state), this.failures));
	}

	#tick(): void {
		const { phase, questionIndex, phaseEndsAt } = this.state.game;
		const timed = phase === 'open' || phase === 'closed';
		const key = `${phase}:${questionIndex}`;
		if (key !== this.#phaseKey) {
			this.#phaseKey = key;
			this.phaseMs = 0;
			this.remainingMs = null;
		}
		const remaining = timed ? this.#clock.remaining(phaseEndsAt) : null;
		// A better estimate of the server clock must not move the countdown back up.
		this.remainingMs = remaining === null || this.remainingMs === null ? remaining : Math.min(this.remainingMs, remaining);
		if (this.remainingMs === null) return;
		this.phaseMs = Math.max(this.phaseMs, this.remainingMs);
		if (this.remainingMs === 0 && this.#expiredKey !== key) {
			this.#expiredKey = key;
			this.refresh();
		}
	}
}
