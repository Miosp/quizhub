import type { GameView, HostState, Phase, PinView, PlayerState } from '#lib/types.ts';
import { PIN_LENGTH } from '#lib/limits.ts';
import { JOIN_RETRY, retryUnavailable } from '../retry';
import { ServiceError, call, uuid } from './client';

const PIN = new RegExp(`^\\d{${PIN_LENGTH}}$`);
const ANSWER_TIMEOUT_MS = 4000;
const JOIN_TIMEOUT_MS = 4000;

export class GameService {
	constructor(private readonly baseUrl: string) {}

	async create(token: string, quizId: string): Promise<GameView> {
		return call(this.baseUrl, '/games', { method: 'POST', token, body: { quizId: uuid(quizId) } });
	}

	async hostView(token: string, gameId: string): Promise<HostState> {
		return call(this.baseUrl, `/games/${uuid(gameId)}`, { token });
	}

	async prepare(token: string, gameId: string): Promise<void> {
		return call(this.baseUrl, `/games/${uuid(gameId)}/prepare`, { method: 'POST', token });
	}

	async start(token: string, gameId: string): Promise<void> {
		return call(this.baseUrl, `/games/${uuid(gameId)}/start`, { method: 'POST', token });
	}

	async skip(token: string, gameId: string, phase: Phase, questionIndex: number): Promise<void> {
		return call(this.baseUrl, `/games/${uuid(gameId)}/skip`, { method: 'POST', token, body: { phase, questionIndex } });
	}

	async findByPin(pin: string): Promise<PinView> {
		if (!PIN.test(pin)) throw new ServiceError(404, 'not_found', 'game not found');
		return call(this.baseUrl, `/pins/${pin}`);
	}

	/** Joining again with the same guest session returns the existing player. */
	async join(guestId: string, gameId: string, nickname: string): Promise<void> {
		const path = `/games/${uuid(gameId)}/players`;
		await retryUnavailable(JOIN_RETRY, () =>
			call(this.baseUrl, path, { method: 'POST', guestId, body: { nickname }, timeoutMs: JOIN_TIMEOUT_MS })
		);
	}

	async playerView(guestId: string, gameId: string): Promise<PlayerState> {
		return call(this.baseUrl, `/games/${uuid(gameId)}/me`, { guestId });
	}

	async answer(guestId: string, gameId: string, questionIndex: number, option: number): Promise<void> {
		return call(this.baseUrl, `/games/${uuid(gameId)}/answers`, {
			method: 'POST',
			guestId,
			body: { questionIndex, option },
			timeoutMs: ANSWER_TIMEOUT_MS
		});
	}
}
