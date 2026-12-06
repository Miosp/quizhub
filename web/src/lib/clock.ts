/** Estimates the server's clock from response times, independent of the device clock. */
export class ServerClock {
	#offset: number | null = null;
	#bestRoundTrip = Infinity;

	constructor(private readonly local: () => number = () => performance.now()) {}

	/** The sample with the shortest round trip is the most accurate one. */
	sample(serverTime: number, sentAt: number, receivedAt: number): void {
		const roundTrip = receivedAt - sentAt;
		if (roundTrip > this.#bestRoundTrip) return;
		this.#bestRoundTrip = roundTrip;
		this.#offset = serverTime + roundTrip / 2 - receivedAt;
	}

	/** Server time in ms, or null before the first sample. */
	now(): number | null {
		return this.#offset === null ? null : this.local() + this.#offset;
	}

	remaining(endsAt: number): number | null {
		const now = this.now();
		return now === null ? null : Math.max(0, endsAt - now);
	}
}
