/**
 * Keeps the screen on until the returned function is called. Browsers without wake locks, and those that refuse one, for
 * example to save power, just behave as usual.
 */
export function keepScreenAwake(): () => void {
	let lock: WakeLockSentinel | undefined;
	let stopped = false;
	const isHeld = () => lock !== undefined && !lock.released;

	const request = async () => {
		if (isHeld() || document.visibilityState !== 'visible') return;
		try {
			const granted = await navigator.wakeLock?.request('screen');
			if (stopped || isHeld()) await granted?.release();
			else lock = granted;
		} catch {
			// The next tap or return to the page asks again.
		}
	};

	// The browser releases the lock whenever the page is hidden.
	document.addEventListener('visibilitychange', request);
	// Safari grants the first lock of a page only shortly after a tap.
	document.addEventListener('click', request);
	void request();
	return () => {
		stopped = true;
		document.removeEventListener('visibilitychange', request);
		document.removeEventListener('click', request);
		void lock?.release();
	};
}
