const FEATURES_PROFILE = 'features';
const AGENT_TIMEOUT_MS = 1000;
export const FLAGS_CACHE_MS = 5000;

/** The agent returns a feature-flag profile as `{ "<flag>": { "enabled": bool }, ... }`. */
type FlagValues = Record<string, { enabled?: unknown } | undefined>;

/** Flags of the `features` profile, read from the AppConfig agent sidecar; off when it cannot answer. */
export class FeatureFlags {
	private cached: { values: Promise<FlagValues>; expiresAt: number } | null = null;

	constructor(
		/** Absent where no agent runs, as in local development. */
		private readonly agentUrl: string | undefined,
		private readonly now: () => number = Date.now
	) {}

	async isEnabled(name: string): Promise<boolean> {
		return (await this.values())[name]?.enabled === true;
	}

	private values(): Promise<FlagValues> {
		if (!this.agentUrl) return Promise.resolve({});
		if (!this.cached || this.now() >= this.cached.expiresAt) {
			this.cached = { values: fetchFlags(this.agentUrl), expiresAt: this.now() + FLAGS_CACHE_MS };
		}
		return this.cached.values;
	}
}

async function fetchFlags(agentUrl: string): Promise<FlagValues> {
	try {
		const response = await fetch(`${agentUrl}/${FEATURES_PROFILE}`, {
			headers: { accept: 'application/json' },
			signal: AbortSignal.timeout(AGENT_TIMEOUT_MS)
		});
		if (!response.ok) return {};
		const values: unknown = await response.json();
		return typeof values === 'object' && values !== null ? (values as FlagValues) : {};
	} catch {
		return {};
	}
}
