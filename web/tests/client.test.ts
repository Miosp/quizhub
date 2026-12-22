import { afterEach, describe, expect, it, vi } from 'vitest';
import { AnswerSubmission } from '#lib/answer.svelte.ts';
import { ServerClock } from '#lib/clock.ts';
import { GamePoller, nextDelay } from '#lib/poller.svelte.ts';
import { readFlags, setFlag } from '#lib/flags.ts';
import { PendingStart, REPEAT_START_AFTER_MS } from '#lib/pending-start.svelte.ts';
import { forgetSubmissionId, submissionIdFor } from '#lib/submission-id.ts';
import type { GameView } from '#lib/types.ts';
import { randomUuid } from '#lib/uuid.ts';
import { keepScreenAwake } from '#lib/wake-lock.ts';

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('server clock', () => {
	it('does not depend on the device clock', () => {
		let local = 0;
		const clock = new ServerClock(() => local);
		expect(clock.remaining(1)).toBeNull();
		clock.sample(1_000_000, 0, 100);
		local = 100;
		expect(clock.now()).toBe(1_000_050);
		local = 1100;
		expect(clock.remaining(1_002_050)).toBe(1000);
		expect(clock.remaining(1)).toBe(0);
	});

	it('prefers the fastest response', () => {
		const clock = new ServerClock(() => 0);
		clock.sample(1000, 0, 20);
		clock.sample(4490, 0, 4000);
		expect(clock.now()).toBe(990);
	});

	it('recovers when the local clock stood still while the device slept', () => {
		const SLEEP_MS = 120_000;
		let local = 0;
		const clock = new ServerClock(() => local);
		clock.sample(1_000_020, 0, 40);
		local = 1000;
		clock.sample(1_000_990 + SLEEP_MS, local - 60, local);
		expect(clock.now()).toBe(1_001_020 + SLEEP_MS);

		// From here on, the fastest response wins again.
		clock.sample(1_001_000 + SLEEP_MS, local - 100, local);
		expect(clock.now()).toBe(1_001_020 + SLEEP_MS);
	});
});

it('keeps one submission ID per quiz until it succeeds', () => {
	const values = new Map<string, string>();
	const storage = {
		getItem: (key: string) => values.get(key) ?? null,
		setItem: (key: string, value: string) => void values.set(key, value),
		removeItem: (key: string) => void values.delete(key)
	};
	const first = submissionIdFor('a', ['v1', 'text'], storage);
	expect(submissionIdFor('a', ['v1', 'text'], storage)).toBe(first);
	expect(submissionIdFor('b', ['v1', 'text'], storage)).not.toBe(first);
	const changedQuiz = submissionIdFor('a', ['v2', 'text'], storage);
	const changedDescription = submissionIdFor('a', ['v2', 'other'], storage);
	expect(new Set([first, changedQuiz, changedDescription]).size).toBe(3);
	expect(submissionIdFor('a', ['v2', 'other'], storage)).toBe(changedDescription);
	forgetSubmissionId('a', storage);
	expect(submissionIdFor('a', ['v2', 'other'], storage)).not.toBe(changedDescription);
	storage.setItem('quizhub-submission-a', 'damaged');
	expect(submissionIdFor('a', ['v2', 'other'], storage)).toMatch(/^[0-9a-f-]{36}$/);
});

it('generates version 4 UUIDs', () => {
	expect(randomUuid()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

describe('flags', () => {
	const content = '{"version":"1","flags":{"a":{"name":"a"}},"values":{"a":{"enabled":false,"extra":1}}}';

	it('can be read and switched without touching the rest', () => {
		expect(readFlags(content)).toEqual([{ name: 'a', enabled: false }]);
		const changed = setFlag(content, 'a', true);
		expect(JSON.parse(changed)).toEqual({ version: '1', flags: { a: { name: 'a' } }, values: { a: { enabled: true, extra: 1 } } });
		expect(setFlag(content, 'missing', true)).toBe(content);
	});

	it('are empty for other documents', () => {
		for (const other of ['', 'null', '{}', '[]']) expect(readFlags(other)).toEqual([]);
	});
});

describe('answer', () => {
	const send = async (replies: (Response | Error)[], isOpen = true) => {
		vi.spyOn(Math, 'random').mockReturnValue(0);
		const fetch = vi.fn(async () => {
			const reply = replies.shift();
			if (!reply || reply instanceof Error) throw reply;
			return reply;
		});
		vi.stubGlobal('fetch', fetch);
		const submission = new AnswerSubmission('/answers', 0, 1, () => isOpen);
		await submission.send();
		return { state: submission.state, message: submission.message, requests: fetch.mock.calls.length };
	};
	const failure = (status: number, error: string) => Response.json({ error, message: error }, { status });

	it('survives lost requests and lost responses', async () => {
		const lost = new TypeError('network');
		expect(await send([lost, failure(503, 'unavailable'), new Response(null, { status: 202 })])).toMatchObject({ state: 'accepted', requests: 3 });
		expect(await send([lost, failure(409, 'already_answered')])).toMatchObject({ state: 'accepted', requests: 2 });
	});

	it('retries what proxies answer while a task is replaced', async () => {
		const replies = [502, 503, 504].map((status) => new Response('', { status }));
		expect(await send([...replies, new Response(null, { status: 202 })])).toMatchObject({ state: 'accepted', requests: 4 });
	});

	it('reports rejections without repeating them', async () => {
		expect(await send([failure(409, 'question_closed')])).toMatchObject({ state: 'failed', requests: 1, message: 'question_closed' });
		expect(await send([failure(500, 'internal')])).toMatchObject({ state: 'failed', requests: 1 });
	});

	it('gives up when the question closes', async () => {
		expect(await send([new TypeError('network')], false)).toMatchObject({ state: 'failed', requests: 1 });
	});
});

it('backs off with jitter while polling fails', () => {
	expect(nextDelay(1000, 0, () => 0.5)).toBe(1000);
	expect(nextDelay(1000, 2, () => 0.5)).toBe(4000);
	expect(nextDelay(1000, 10, () => 0.5)).toBe(8000);
	expect(nextDelay(1000, 0, () => 0)).toBe(800);
	expect(nextDelay(1000, 0, () => 1)).toBeCloseTo(1200);
});

it('lets the host repeat a start that has no effect', () => {
	vi.useFakeTimers();
	const start = new PendingStart();
	const stop = start.watch();
	vi.advanceTimersByTime(REPEAT_START_AFTER_MS - 1);
	expect(start.overdue).toBe(false);
	vi.advanceTimersByTime(1);
	expect(start.overdue).toBe(true);
	stop();
	expect(start.overdue).toBe(false);
	vi.advanceTimersByTime(REPEAT_START_AFTER_MS);
	expect(start.overdue).toBe(false);
});

describe('screen wake lock', () => {
	/** A page whose wake lock requests are answered by `grant`. */
	function phone(grant: () => Promise<void> = async () => undefined) {
		const page = Object.assign(new EventTarget(), { visibilityState: 'visible' });
		const locks: { released: boolean; release: () => Promise<void> }[] = [];
		const request = vi.fn(async () => {
			await grant();
			const lock = { released: false, release: async () => void (lock.released = true) };
			locks.push(lock);
			return lock;
		});
		vi.stubGlobal('document', page);
		vi.stubGlobal('navigator', { wakeLock: { request } });
		return {
			request,
			held: () => locks.filter((lock) => !lock.released).length,
			async show(visibilityState: 'visible' | 'hidden') {
				// The browser itself releases the locks of a hidden page.
				if (visibilityState === 'hidden') for (const lock of locks) lock.released = true;
				page.visibilityState = visibilityState;
				page.dispatchEvent(new Event('visibilitychange'));
				await settled();
			},
			async tap() {
				page.dispatchEvent(new Event('click'));
				await settled();
			}
		};
	}
	const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

	it('is taken again when the page becomes visible, and released at the end', async () => {
		const env = phone();
		const stop = keepScreenAwake();
		await settled();
		expect(env.held()).toBe(1);
		await env.show('hidden');
		expect(env.held()).toBe(0);
		await env.show('visible');
		expect(env.held()).toBe(1);
		stop();
		expect(env.held()).toBe(0);
		await env.show('visible');
		expect(env.request).toHaveBeenCalledTimes(2);
	});

	it('is asked for again with a tap after a refusal, and only then', async () => {
		let refuse = true;
		const env = phone(async () => {
			if (refuse) throw new DOMException('refused', 'NotAllowedError');
		});
		const stop = keepScreenAwake();
		await settled();
		expect(env.held()).toBe(0);
		refuse = false;
		await env.tap();
		await env.tap();
		expect(env.held()).toBe(1);
		expect(env.request).toHaveBeenCalledTimes(2);
		stop();
	});

	it('is not kept when it is granted late or twice', async () => {
		const env = phone();
		const stop = keepScreenAwake();
		await env.tap();
		expect(env.request).toHaveBeenCalledTimes(2);
		expect(env.held()).toBe(1);
		await env.show('hidden');
		void env.show('visible');
		stop();
		await settled();
		expect(env.held()).toBe(0);
	});

	it('is optional', async () => {
		phone();
		vi.stubGlobal('navigator', {});
		const stop = keepScreenAwake();
		await settled();
		stop();
	});
});

describe('countdown', () => {
	const NEVER_MS = 3_600_000;
	const view = (phase: GameView['phase'], phaseEndsAt: number, serverTime: number): { game: GameView } => ({
		game: { id: 'g', title: 't', phase, playerCount: 1, maxPlayers: 10, questionIndex: 0, questionCount: 2, phaseEndsAt, serverTime, question: null }
	});

	/** A browser whose clock, frames and responses the test moves by hand. */
	function browser(replies: { roundTripMs: number; state: { game: GameView } }[]) {
		let local = 0;
		let frames: FrameRequestCallback[] = [];
		const listeners = { addEventListener: () => undefined, removeEventListener: () => undefined };
		vi.stubGlobal('document', { visibilityState: 'visible', ...listeners });
		vi.stubGlobal('window', listeners);
		vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
		vi.stubGlobal('cancelAnimationFrame', () => (frames = []));
		vi.spyOn(performance, 'now').mockImplementation(() => local);
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => {
				const { roundTripMs, state } = replies.shift()!;
				local += roundTripMs;
				return Response.json(state);
			})
		);
		return {
			passMs(ms: number) {
				local += ms;
				const due = frames;
				frames = [];
				for (const frame of due) frame(local);
			},
			settled: () => new Promise((resolve) => setTimeout(resolve, 0))
		};
	}

	it('moves every frame and never back up when a better clock sample arrives', async () => {
		// The first response is slow and puts the server clock 1000 ms ahead; the second, faster one says 700 ms.
		const env = browser([
			{ roundTripMs: 400, state: view('open', 11_000, 1200) },
			{ roundTripMs: 100, state: view('open', 11_000, 2150) },
			{ roundTripMs: 100, state: view('closed', 16_000, 3000) }
		]);
		const poller = new GamePoller('/api', view('lobby', 0, 0), () => NEVER_MS);
		const stop = poller.start();
		await env.settled();
		expect(poller.remainingMs).toBe(9600);

		env.passMs(16);
		expect(poller.remainingMs).toBe(9584);
		env.passMs(1000);
		const before = poller.remainingMs!;

		poller.refresh();
		await env.settled();
		expect(poller.remainingMs).toBeLessThanOrEqual(before);
		for (let frame = 0; frame < 30; frame++) {
			const last = poller.remainingMs!;
			env.passMs(16);
			expect(poller.remainingMs).toBeLessThanOrEqual(last);
		}
		expect(poller.remainingMs).toBeLessThan(before);

		poller.refresh();
		await env.settled();
		expect(poller.remainingMs).toBeGreaterThan(before);
		stop();
	});
});
