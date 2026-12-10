import { afterEach, describe, expect, it, vi } from 'vitest';
import { FLAGS_CACHE_MS, FeatureFlags } from '#lib/server/feature-flags.ts';

const AGENT_URL = 'http://localhost:2772/applications/app/environments/env/configurations';

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

function agent(...replies: (Response | Error)[]) {
	const fetch = vi.fn(async (_url: string, _init: RequestInit) => {
		const reply = replies.length > 1 ? replies.shift() : replies[0];
		if (!reply || reply instanceof Error) throw reply;
		return reply;
	});
	vi.stubGlobal('fetch', fetch);
	return fetch;
}

const flags = (values: Record<string, boolean>) =>
	new Response(JSON.stringify(Object.fromEntries(Object.entries(values).map(([name, enabled]) => [name, { enabled }]))));

describe('feature flags', () => {
	it('reads the features profile from the agent, with a timeout', async () => {
		const fetch = agent(flags({ maintenance_banner: true, double_points: false }));
		const features = new FeatureFlags(AGENT_URL);
		expect(await features.isEnabled('maintenance_banner')).toBe(true);
		expect(await features.isEnabled('double_points')).toBe(false);
		expect(await features.isEnabled('unknown')).toBe(false);
		const [url, init] = fetch.mock.calls[0] ?? [];
		expect(url).toBe(`${AGENT_URL}/features`);
		expect(init?.signal).toBeInstanceOf(AbortSignal);
	});

	it.each([
		['the agent does not answer', new TypeError('fetch failed')],
		['the agent fails', new Response('', { status: 500 })],
		['the agent answers something else', new Response('not json')]
	])('are off when %s', async (_, reply) => {
		agent(reply);
		expect(await new FeatureFlags(AGENT_URL).isEnabled('maintenance_banner')).toBe(false);
	});

	it('are off without an agent', async () => {
		const fetch = agent(flags({ maintenance_banner: true }));
		expect(await new FeatureFlags(undefined).isEnabled('maintenance_banner')).toBe(false);
		expect(fetch).not.toHaveBeenCalled();
	});

	it('ask the agent again only when the cached answer is old', async () => {
		const fetch = agent(new TypeError('fetch failed'), flags({ maintenance_banner: true }));
		let now = 0;
		const features = new FeatureFlags(AGENT_URL, () => now);
		expect(await features.isEnabled('maintenance_banner')).toBe(false);
		now = FLAGS_CACHE_MS - 1;
		expect(await features.isEnabled('maintenance_banner')).toBe(false);
		expect(fetch).toHaveBeenCalledTimes(1);
		now = FLAGS_CACHE_MS;
		expect(await features.isEnabled('maintenance_banner')).toBe(true);
		expect(fetch).toHaveBeenCalledTimes(2);
	});

	it('share one request between concurrent readers', async () => {
		const fetch = agent(flags({ maintenance_banner: true }));
		const features = new FeatureFlags(AGENT_URL);
		const answers = await Promise.all([features.isEnabled('maintenance_banner'), features.isEnabled('double_points')]);
		expect(answers).toEqual([true, false]);
		expect(fetch).toHaveBeenCalledTimes(1);
	});
});
