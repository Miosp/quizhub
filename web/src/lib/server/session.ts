import { IssuerUnavailableError, RejectedError, randomToken, type OidcClient, type Tokens } from './oidc';
import type { SessionStore, StoredSession } from './session-store';

const MINUTE_MS = 60_000;
export const SESSION_LIFETIME_MS = 12 * 60 * MINUTE_MS;
/** Tokens are renewed early enough to outlive the request they are used in. */
const REFRESH_MARGIN_MS = MINUTE_MS;
const REFRESH_LOCK_MS = 15_000;
const REFRESH_POLL_MS = 200;
const REFRESH_WAIT_MS = 6000;

export interface Session {
	id: string;
	hostId: string;
	email: string;
	accessToken: string;
	isAdmin: boolean;
}

type OidcOperations = Pick<OidcClient, 'refresh' | 'revoke' | 'verifyAccessToken'>;

export class SessionManager {
	readonly #refreshes = new Map<string, Promise<StoredSession | null>>();

	constructor(
		private readonly store: SessionStore,
		private readonly oidc: OidcOperations,
		private readonly now: () => number = Date.now
	) {}

	/** Starts a session under a new ID. */
	async create(signIn: Tokens & { hostId: string; email: string; refreshToken: string }): Promise<string> {
		const id = randomToken();
		await this.store.create(id, {
			hostId: signIn.hostId,
			email: signIn.email,
			accessToken: signIn.accessToken,
			accessExpiresAt: signIn.accessExpiresAt,
			refreshToken: signIn.refreshToken,
			expiresAt: this.now() + SESSION_LIFETIME_MS
		});
		return id;
	}

	/** Current session with a usable access token, or null if the user has to sign in again. */
	async load(id: string): Promise<Session | null> {
		const stored = await this.store.get(id);
		// Expired items stay in the table until DynamoDB gets around to removing them.
		if (!stored || stored.expiresAt <= this.now()) return null;
		const fresh = this.#isFresh(stored) ? stored : await this.#refreshOnce(id, stored);
		if (!fresh) return null;
		try {
			const claims = await this.oidc.verifyAccessToken(fresh.accessToken);
			if (claims.hostId !== stored.hostId) throw new RejectedError('session of another user');
			return { id, hostId: stored.hostId, email: stored.email, accessToken: fresh.accessToken, isAdmin: claims.isAdmin };
		} catch (error) {
			if (!(error instanceof RejectedError)) throw error;
			await this.store.delete(id);
			return null;
		}
	}

	async end(id: string): Promise<void> {
		const stored = await this.store.get(id);
		await this.store.delete(id);
		if (stored) await this.oidc.revoke(stored.refreshToken);
	}

	#isFresh(session: StoredSession): boolean {
		return session.accessExpiresAt - REFRESH_MARGIN_MS > this.now();
	}

	/** Single-flight within this process. */
	#refreshOnce(id: string, stored: StoredSession): Promise<StoredSession | null> {
		let refresh = this.#refreshes.get(id);
		if (!refresh) {
			refresh = this.#refresh(id, stored).finally(() => this.#refreshes.delete(id));
			this.#refreshes.set(id, refresh);
		}
		return refresh;
	}

	/** Single-flight across processes, since a rotated refresh token works only once. */
	async #refresh(id: string, stored: StoredSession): Promise<StoredSession | null> {
		const locked = await this.store.lockRefresh(id, this.now(), REFRESH_LOCK_MS);
		if (!locked) return this.#waitForRefresh(id, stored);
		if (this.#isFresh(locked)) {
			await this.store.unlockRefresh(id);
			return locked;
		}
		try {
			const tokens = await this.oidc.refresh(locked.refreshToken);
			const renewed = {
				accessToken: tokens.accessToken,
				accessExpiresAt: tokens.accessExpiresAt,
				refreshToken: tokens.refreshToken ?? locked.refreshToken
			};
			const stillSignedIn = await this.store.renew(id, renewed);
			return stillSignedIn ? { ...locked, ...renewed } : null;
		} catch (error) {
			if (error instanceof RejectedError) {
				await this.store.delete(id);
				return null;
			}
			await this.store.unlockRefresh(id);
			return this.#orStillValid(stored, error);
		}
	}

	async #waitForRefresh(id: string, stored: StoredSession): Promise<StoredSession | null> {
		const deadline = this.now() + REFRESH_WAIT_MS;
		while (this.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, REFRESH_POLL_MS));
			const current = await this.store.get(id);
			if (!current) return null;
			if (this.#isFresh(current)) return current;
		}
		return this.#orStillValid(stored, new IssuerUnavailableError('refresh did not finish'));
	}

	#orStillValid(stored: StoredSession, error: unknown): StoredSession {
		if (stored.accessExpiresAt > this.now()) return stored;
		throw error;
	}
}
