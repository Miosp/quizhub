import type { Plan, Profile } from '#lib/types.ts';
import { WRITE_RETRY, retryUnavailable } from '../retry';
import { call, uuid } from './client';

export class HostsService {
	constructor(private readonly baseUrl: string) {}

	async profile(token: string): Promise<Profile> {
		return call(this.baseUrl, '/me', { token });
	}

	async rename(token: string, displayName: string): Promise<Profile> {
		return retryUnavailable(WRITE_RETRY, () =>
			call(this.baseUrl, '/me', { method: 'PUT', token, body: { displayName } })
		);
	}

	async plan(token: string): Promise<Plan> {
		return call(this.baseUrl, '/me/plan', { token });
	}

	async setPlan(token: string, hostId: string, plan: string): Promise<void> {
		const path = `/hosts/${uuid(hostId)}/plan`;
		return retryUnavailable(WRITE_RETRY, () => call(this.baseUrl, path, { method: 'PUT', token, body: { plan } }));
	}
}
