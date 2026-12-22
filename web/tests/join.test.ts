import { isRedirect } from '@sveltejs/kit';
import { render } from 'svelte/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ServiceError } from '#lib/server/services/client.ts';
import type { Phase } from '#lib/types.ts';
import { load } from '../src/routes/join/[pin]/+page.server.ts';
import JoinPage from '../src/routes/join/[pin]/+page.svelte';

const PIN = '123456';
const GAME_ID = '22222222-2222-4222-8222-222222222222';

const mocks = vi.hoisted(() => ({
	guest: undefined as string | undefined,
	findByPin: vi.fn(),
	playerView: vi.fn()
}));
vi.mock('#lib/server/app.ts', () => ({
	app: {
		cookies: () => ({
			get guest() {
				return mocks.guest;
			},
			ensureGuest: () => (mocks.guest ??= 'new-guest')
		}),
		game: { findByPin: mocks.findByPin, playerView: mocks.playerView }
	}
}));

type LoadEvent = Parameters<typeof load>[0];
type PageData = Extract<Awaited<ReturnType<typeof load>>, object>;

const open = async () => (await load({ params: { pin: PIN }, cookies: {} } as unknown as LoadEvent)) as PageData;
const inPhase = (phase: Phase) => mocks.findByPin.mockResolvedValue({ gameId: GAME_ID, title: 'Capitals', phase });
const page = async () => render(JoinPage, { props: { data: await open(), form: null } as never }).body;

beforeEach(() => {
	mocks.guest = undefined;
	mocks.findByPin.mockReset();
	mocks.playerView.mockReset().mockRejectedValue(new ServiceError(404, 'not_found', 'player not found'));
});

describe('join page', () => {
	it('asks new players for a nickname while the game is in the lobby', async () => {
		inPhase('lobby');
		expect(await page()).toContain('name="nickname"');
		expect(mocks.playerView).not.toHaveBeenCalled();
	});

	it('tells late arrivals that the game has started instead of offering a form that cannot work', async () => {
		mocks.guest = 'guest-of-an-earlier-game';
		for (const phase of ['open', 'closed'] as const) {
			inPhase(phase);
			const body = await page();
			expect(body).toContain('The game has already started.');
			expect(body).not.toContain('<form');
		}
	});

	it('takes players who have already joined back to their game', async () => {
		mocks.guest = 'player';
		mocks.playerView.mockResolvedValue({ nickname: 'Ann' });
		for (const phase of ['lobby', 'open', 'finished'] as const) {
			inPhase(phase);
			const outcome = await open().catch((cause: unknown) => cause);
			expect(isRedirect(outcome) && outcome.location).toBe(`/play/${GAME_ID}`);
		}
		expect(mocks.playerView).toHaveBeenCalledWith('player', GAME_ID);
	});

	it('waits when it cannot tell whether the player has joined', async () => {
		mocks.guest = 'player';
		mocks.playerView.mockRejectedValue(new ServiceError(503, 'unreachable', 'no answer'));
		inPhase('open');
		expect((await open()).game.state).toBe('waking');
	});
});
