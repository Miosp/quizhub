export const REPEAT_START_AFTER_MS = 10_000;

/** A requested start can get lost on its way to the workflow. The game service accepts it again until the game runs. */
export class PendingStart {
	overdue = $state(false);

	/** Call when a start has been requested, and the returned function when it has taken effect. */
	watch(): () => void {
		const timer = setTimeout(() => (this.overdue = true), REPEAT_START_AFTER_MS);
		return () => {
			clearTimeout(timer);
			this.overdue = false;
		};
	}
}
