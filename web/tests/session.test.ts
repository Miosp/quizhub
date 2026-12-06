import { beforeEach, describe, expect, it, vi } from 'vitest';
import { IssuerUnavailableError, RejectedError, type Tokens } from '#lib/server/oidc.ts';
import { SESSION_LIFETIME_MS, SessionManager } from '#lib/server/session.ts';
import type { RenewedTokens, SessionStore, StoredSession } from '#lib/server/session-store.ts';

const MINUTE = 60_000;
const START = 1_000_000_000;

class MemoryStore implements SessionStore {
	readonly items = new Map<string, StoredSession>();
	readonly locks = new Map<string, number>();

	async create(id: string, session: StoredSession) {
		this.items.set(id, session);
	}
	async get(id: string) {
		return this.items.get(id) ?? null;
	}
	async delete(id: string) {
		this.items.delete(id);
	}
	async renew(id: string, tokens: RenewedTokens) {
		const current = this.items.get(id);
		if (!current) return false;
		this.items.set(id, { ...current, ...tokens });
		this.locks.delete(id);
		return true;
	}
	async lockRefresh(id: string, now: number, lockMs: number) {
		if ((this.locks.get(id) ?? 0) >= now) return null;
		this.locks.set(id, now + lockMs);
		return this.items.get(id) ?? null;
	}
	async unlockRefresh(id: string) {
		this.locks.delete(id);
	}
}

let now: number;
let store: MemoryStore;
let oidc: { refresh: ReturnType<typeof vi.fn>; revoke: ReturnType<typeof vi.fn>; verifyAccessToken: ReturnType<typeof vi.fn> };
let sessions: SessionManager;
let id: string;

const manager = () => new SessionManager(store, oidc as never, () => now);

const refreshed = (): Tokens => ({ accessToken: 'access-2', accessExpiresAt: now + 60 * MINUTE });

beforeEach(async () => {
	now = START;
	store = new MemoryStore();
	oidc = {
		refresh: vi.fn(async () => refreshed()),
		revoke: vi.fn(async () => undefined),
		verifyAccessToken: vi.fn(async () => ({ hostId: 'host', isAdmin: false }))
	};
	sessions = manager();
	id = await sessions.create({
		hostId: 'host',
		email: 'host@example.com',
		accessToken: 'access-1',
		accessExpiresAt: now + 60 * MINUTE,
		refreshToken: 'refresh-1'
	});
});

describe('loading', () => {
	it('returns the session while the token is fresh', async () => {
		expect(await sessions.load(id)).toEqual({
			id,
			hostId: 'host',
			email: 'host@example.com',
			accessToken: 'access-1',
			isAdmin: false
		});
		expect(oidc.refresh).not.toHaveBeenCalled();
	});

	it('does not know other IDs', async () => {
		expect(await sessions.load('guessed')).toBeNull();
	});

	it('ignores expired sessions that are still in the table', async () => {
		now += SESSION_LIFETIME_MS;
		expect(await sessions.load(id)).toBeNull();
		expect(oidc.refresh).not.toHaveBeenCalled();
	});

	it('ends sessions with an invalid token', async () => {
		oidc.verifyAccessToken.mockRejectedValue(new RejectedError('forged'));
		expect(await sessions.load(id)).toBeNull();
		expect(store.items.size).toBe(0);
	});

	it('ends sessions whose token belongs to another user', async () => {
		oidc.verifyAccessToken.mockResolvedValue({ hostId: 'other', isAdmin: true });
		expect(await sessions.load(id)).toBeNull();
	});

	it('keeps sessions while the signing keys are unavailable', async () => {
		oidc.verifyAccessToken.mockRejectedValue(new IssuerUnavailableError());
		await expect(sessions.load(id)).rejects.toBeInstanceOf(IssuerUnavailableError);
		expect(store.items.size).toBe(1);
	});
});

describe('refreshing', () => {
	beforeEach(() => {
		now += 59.5 * MINUTE;
	});

	it('renews the tokens and keeps the refresh token unless it was rotated', async () => {
		expect((await sessions.load(id))?.accessToken).toBe('access-2');
		expect(store.items.get(id)?.refreshToken).toBe('refresh-1');
		now += 60 * MINUTE;
		oidc.refresh.mockImplementation(async () => ({ ...refreshed(), refreshToken: 'refresh-2' }));
		await sessions.load(id);
		expect(store.items.get(id)?.refreshToken).toBe('refresh-2');
	});

	it('happens once for parallel requests', async () => {
		const loads = await Promise.all(Array.from({ length: 10 }, () => sessions.load(id)));
		expect(loads.every((session) => session?.accessToken === 'access-2')).toBe(true);
		expect(oidc.refresh).toHaveBeenCalledTimes(1);
	});

	it('happens once for parallel requests to different tasks', async () => {
		oidc.refresh.mockImplementation(async () => {
			await new Promise((resolve) => setTimeout(resolve, 50));
			return refreshed();
		});
		const loads = await Promise.all([manager().load(id), manager().load(id), manager().load(id)]);
		expect(loads.map((session) => session?.accessToken)).toEqual(['access-2', 'access-2', 'access-2']);
		expect(oidc.refresh).toHaveBeenCalledTimes(1);
	});

	it('takes over from a task that died while refreshing', async () => {
		store.locks.set(id, now - 1);
		expect((await sessions.load(id))?.accessToken).toBe('access-2');
	});

	it('ends the session when the refresh token is rejected', async () => {
		oidc.refresh.mockRejectedValue(new RejectedError('invalid_grant'));
		expect(await sessions.load(id)).toBeNull();
		expect(store.items.size).toBe(0);
	});

	it('uses the old token as long as it is valid when the issuer is down', async () => {
		oidc.refresh.mockRejectedValue(new IssuerUnavailableError());
		expect((await sessions.load(id))?.accessToken).toBe('access-1');
		now += MINUTE;
		await expect(sessions.load(id)).rejects.toBeInstanceOf(IssuerUnavailableError);
		expect(store.items.size).toBe(1);
		expect(store.locks.size).toBe(0);
	});

	it('does not revive a session that was ended meanwhile', async () => {
		oidc.refresh.mockImplementation(async () => {
			await sessions.end(id);
			return refreshed();
		});
		expect(await sessions.load(id)).toBeNull();
		expect(store.items.size).toBe(0);
	});
});

it('revokes the refresh token when the session ends', async () => {
	await sessions.end(id);
	expect(store.items.size).toBe(0);
	expect(oidc.revoke).toHaveBeenCalledWith('refresh-1');
});
