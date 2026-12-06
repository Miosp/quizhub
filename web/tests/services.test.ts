import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseCommand } from '#lib/server/game-command.ts';
import { parseTaskMetadata } from '#lib/server/identity.ts';
import { parseQuestions } from '#lib/server/questions.ts';
import { actionFailure, apiFailure, deferred, loaded, userMessage } from '#lib/server/responses.ts';
import { retryUnavailable } from '#lib/server/retry.ts';
import { ServiceError, call } from '#lib/server/services/client.ts';
import { GameService } from '#lib/server/services/game.ts';
import { LibraryService } from '#lib/server/services/library.ts';
import type { Deferred } from '#lib/types.ts';

const BASE = 'http://service';
const ID = '33333333-3333-4333-8333-333333333333';
const GUEST = '44444444-4444-4444-8444-444444444444';

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

type Reply = { status: number; body?: unknown } | Error;

function answer(...replies: Reply[]) {
	const fetch = vi.fn(async (_url: string, _init: RequestInit) => {
		const reply = replies.length > 1 ? replies.shift() : replies[0];
		if (!reply || reply instanceof Error) throw reply;
		return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), { status: reply.status });
	});
	vi.stubGlobal('fetch', fetch);
	return fetch;
}

const UNAVAILABLE = { status: 503, body: { error: 'unavailable', message: 'busy' } };

describe('calls', () => {
	it('send credentials and JSON, and time out', async () => {
		const fetch = answer({ status: 200, body: { ok: 1 } });
		expect(await call(BASE, '/x', { method: 'PUT', token: 't', guestId: 'g', body: { a: 1 } })).toEqual({ ok: 1 });
		const [url, init] = fetch.mock.calls[0] ?? [];
		expect(url).toBe('http://service/x');
		expect(init?.headers).toMatchObject({ authorization: 'Bearer t', 'x-guest-session': 'g' });
		expect(init?.body).toBe('{"a":1}');
		expect(init?.signal).toBeInstanceOf(AbortSignal);
	});

	it('accept empty responses', async () => {
		answer({ status: 202 });
		expect(await call(BASE, '/x', { method: 'POST' })).toBeUndefined();
	});

	it('report the code of the service', async () => {
		answer({ status: 409, body: { error: 'game_full', message: 'full' } });
		await expect(call(BASE, '/x')).rejects.toMatchObject({ status: 409, code: 'game_full' });
		answer({ status: 500 });
		await expect(call(BASE, '/x')).rejects.toMatchObject({ status: 500, code: 'unknown' });
	});

	it('treat network failures as unavailable, with unknown outcome for writes', async () => {
		answer(new TypeError('fetch failed'));
		await expect(call(BASE, '/x')).rejects.toMatchObject({ status: 503, outcomeUnknown: false });
		await expect(call(BASE, '/x', { method: 'POST' })).rejects.toMatchObject({ status: 503, outcomeUnknown: true });
		answer({ status: 504 });
		await expect(call(BASE, '/x')).rejects.toMatchObject({ status: 503 });
	});

	it('take only a 503 of the service itself as a definite failure', async () => {
		answer(UNAVAILABLE);
		await expect(call(BASE, '/x', { method: 'POST' })).rejects.toMatchObject({ status: 503, outcomeUnknown: false });
		for (const body of [undefined, { message: 'proxy' }]) {
			answer({ status: 503, body });
			await expect(call(BASE, '/x', { method: 'POST' })).rejects.toMatchObject({ status: 503, outcomeUnknown: true });
			await expect(call(BASE, '/x')).rejects.toMatchObject({ outcomeUnknown: false });
		}
	});

	it('never leave the intended path', async () => {
		const fetch = answer({ status: 200, body: {} });
		const library = new LibraryService(BASE);
		const game = new GameService(BASE);
		for (const id of ['..', '../moderation', `${ID}/publish`, '', `${ID}?x`]) {
			await expect(library.quiz('t', id)).rejects.toMatchObject({ status: 404 });
			await expect(game.hostView('t', id)).rejects.toMatchObject({ status: 404 });
		}
		for (const pin of ['..', '12345', '1234567', '12345x', '１２３４５６']) {
			await expect(game.findByPin(pin)).rejects.toMatchObject({ status: 404 });
		}
		expect(fetch).not.toHaveBeenCalled();
	});
});

describe('retries', () => {
	const options = { attempts: 4, baseMs: 100, capMs: 250, budgetMs: 10_000, random: () => 0.5 };

	it('use growing, capped delays', async () => {
		const sleep = vi.fn(async (_ms: number) => undefined);
		const operation = vi.fn(async () => {
			throw new ServiceError(503, 'unavailable', '');
		});
		await expect(retryUnavailable({ ...options, sleep }, operation)).rejects.toMatchObject({ status: 503 });
		expect(operation).toHaveBeenCalledTimes(4);
		expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([50, 100, 125]);
	});

	it('stop when the time is used up, with a known outcome', async () => {
		let time = 0;
		const operation = vi.fn(async () => {
			time += 6000;
			throw new ServiceError(503, 'unreachable', '', true);
		});
		const attempt = retryUnavailable({ ...options, sleep: async () => undefined, now: () => time }, operation);
		await expect(attempt).rejects.toMatchObject({ status: 503, outcomeUnknown: false });
		expect(operation).toHaveBeenCalledTimes(2);
	});

	it('stop at any other error', async () => {
		const operation = vi.fn(async () => {
			throw new ServiceError(409, 'game_full', '');
		});
		await expect(retryUnavailable(options, operation)).rejects.toMatchObject({ code: 'game_full' });
		expect(operation).toHaveBeenCalledTimes(1);
	});

	it('repeat a join with the same guest session', async () => {
		vi.spyOn(Math, 'random').mockReturnValue(0);
		const fetch = answer(UNAVAILABLE, new TypeError('lost'), { status: 200, body: {} });
		await new GameService(BASE).join(GUEST, ID, 'Ann');
		expect(fetch).toHaveBeenCalledTimes(3);
		for (const [, init] of fetch.mock.calls) expect(init.headers).toMatchObject({ 'x-guest-session': GUEST });
	});

	it('repeat a publication with the same submission ID', async () => {
		vi.spyOn(Math, 'random').mockReturnValue(0);
		const fetch = answer(UNAVAILABLE, { status: 202, body: { id: ID } });
		await new LibraryService(BASE).publish('t', ID, GUEST, 'text');
		expect(fetch.mock.calls.map(([, init]) => JSON.parse(String(init.body)).submissionId)).toEqual([GUEST, GUEST]);
	});

	it('never repeat what is not idempotent', async () => {
		const fetch = answer(UNAVAILABLE);
		const library = new LibraryService(BASE);
		const game = new GameService(BASE);
		const once = [
			() => library.createQuiz('t', { title: 'x', questions: [] }),
			() => library.copyTemplate('t', ID),
			() => library.approve('t', ID),
			() => game.create('t', ID),
			() => game.skip('t', ID, 'open', 0)
		];
		for (const operation of once) await expect(operation()).rejects.toMatchObject({ status: 503 });
		expect(fetch).toHaveBeenCalledTimes(once.length);
	});
});

describe('responses', () => {
	const failing = (status: number, code = 'x', unknown = false) => Promise.reject(new ServiceError(status, code, 'title is bad', unknown));

	it('turn an unavailable service into a waking page', async () => {
		expect(await loaded(failing(503))).toEqual({ state: 'waking' });
		expect(await loaded(Promise.resolve(1))).toEqual({ state: 'ready', data: 1 });
		await expect(loaded(failing(404, 'not_found'))).rejects.toMatchObject({ status: 404 });
	});

	it('include quick data in the page, and quick failures as error pages', async () => {
		expect(await deferred(Promise.resolve(1))).toEqual({ state: 'ready', data: 1 });
		expect(await deferred(failing(503))).toEqual({ state: 'waking' });
		await expect(deferred(failing(404, 'not_found'), { notFound: 'No such template.' })).rejects.toMatchObject({
			status: 404,
			body: { message: 'No such template.' }
		});
	});

	it('let the page show without slow data, which follows', async () => {
		const WAIT_MS = 10;
		const slowRead = () => {
			const read = Promise.withResolvers<number>();
			return { read, page: deferred(read.promise, { notFound: 'No such template.' }, WAIT_MS) };
		};
		const later = (result: Deferred<number>) => {
			if (result.state !== 'loading') throw new Error(`expected loading, got ${result.state}`);
			return result.later;
		};

		const arriving = slowRead();
		const arrived = later(await arriving.page);
		arriving.read.resolve(1);
		expect(await arrived).toEqual({ state: 'ready', data: 1 });

		const unavailable = slowRead();
		const waking = later(await unavailable.page);
		unavailable.read.reject(new ServiceError(503, 'unreachable', 'a service did not respond in time'));
		expect(await waking).toEqual({ state: 'waking' });

		const failing = slowRead();
		const failed = later(await failing.page);
		failing.read.reject(new ServiceError(404, 'not_found', 'not found'));
		await expect(failed).rejects.toMatchObject({ status: 404, body: { message: 'No such template.' } });
	});

	it('do not hide programming errors', async () => {
		await expect(loaded(Promise.reject(new TypeError('bug')))).rejects.toBeInstanceOf(TypeError);
		expect(() => actionFailure(new TypeError('bug'))).toThrow(TypeError);
	});

	it('explain failures', async () => {
		expect(userMessage(new ServiceError(400, 'bad_request', 'title is bad'))).toBe('Title is bad.');
		expect(userMessage(new ServiceError(500, 'internal', 'secret detail'))).not.toContain('secret');
		expect(userMessage(new ServiceError(503, 'unreachable', '', true))).toContain('unclear');
		const unknown = new ServiceError(503, 'unreachable', '', true);
		expect(userMessage(unknown, { repeatable: true })).toContain('safe to try again');
		expect(userMessage(new ServiceError(404, 'not_found', ''), { notFound: 'No game.' })).toBe('No game.');
		expect(userMessage(new ServiceError(409, 'submission_changed', 'x'))).toContain('Submit again');
		expect(actionFailure(new ServiceError(409, 'submission_changed', 'x')).data.code).toBe('submission_changed');
		const response = apiFailure(new ServiceError(409, 'already_answered', 'x'));
		expect(response.status).toBe(409);
		expect(await response.json()).toMatchObject({ error: 'already_answered' });
	});
});

describe('input from browsers', () => {
	it('accepts only known commands', () => {
		expect(parseCommand({ action: 'start', extra: 1 })).toEqual({ action: 'start' });
		expect(parseCommand({ action: 'skip', phase: 'open', questionIndex: 2 })).toEqual({ action: 'skip', phase: 'open', questionIndex: 2 });
		for (const body of [null, 'start', {}, { action: 'delete' }, { action: 'skip', phase: 'lobby', questionIndex: 0 }, { action: 'skip', phase: 'open', questionIndex: -1 }]) {
			expect(parseCommand(body)).toBeNull();
		}
	});

	it('accepts only well-formed questions', () => {
		const question = { text: 'a', options: ['b', 'c'], correctOption: 1 };
		expect(parseQuestions(JSON.stringify([{ ...question, other: 1 }]))).toEqual([{ ...question, imageKey: null }]);
		for (const json of ['', '{}', '[null]', '[{"text":1}]', JSON.stringify([{ ...question, options: [1] }])]) {
			expect(parseQuestions(json)).toBeNull();
		}
	});
});

it('reads the task identity', () => {
	expect(parseTaskMetadata({ AvailabilityZone: 'eu-central-1b', TaskARN: 'arn:aws:ecs:eu-central-1:1:task/quizhub/3f2a99' })).toEqual({
		zone: 'eu-central-1b',
		task: '3f2a'
	});
	expect(parseTaskMetadata({})).toEqual({ zone: 'local', task: 'local' });
});
