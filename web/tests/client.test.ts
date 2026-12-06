import { afterEach, describe, expect, it, vi } from 'vitest';
import { AnswerSubmission } from '#lib/answer.svelte.ts';
import { ServerClock } from '#lib/clock.ts';
import { nextDelay } from '#lib/poller.svelte.ts';
import { readFlags, setFlag } from '#lib/flags.ts';
import { forgetSubmissionId, submissionIdFor } from '#lib/submission-id.ts';
import { randomUuid } from '#lib/uuid.ts';

afterEach(() => {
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
		clock.sample(9999, 0, 4000);
		expect(clock.now()).toBe(990);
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
