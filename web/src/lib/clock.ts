/** Estimates the server's clock from response times, independent of the device clock. */
export class ServerClock {
	#offset: number | null = null;
	#bestRoundTrip = Infinity;

	constructor(private readonly local: () => number = () => performance.now()) {}

	/** The sample with the shortest round trip is the most accurate one. */
	sample(serverTime: number, sentAt: number, receivedAt: number): void {
		const roundTrip = receivedAt - sentAt;
		const offset = serverTime + roundTrip / 2 - receivedAt;
		// An offset is wrong by at most half its round trip. Two that differ by more mean that the local clock stood still
		// in between, as it does on most devices while they sleep, so the old samples no longer count.
		const clockStoodStill = this.#offset !== null && Math.abs(offset - this.#offset) > (roundTrip + this.#bestRoundTrip) / 2;
		if (roundTrip > this.#bestRoundTrip && !clockStoodStill) return;
		this.#bestRoundTrip = roundTrip;
		this.#offset = offset;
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
