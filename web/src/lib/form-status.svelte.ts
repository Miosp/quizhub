import type { SubmitFunction } from '$app/forms';

const CONNECTION_LOST = 'No connection. Check your network and try again. Nothing you entered is lost.';
/** Not a page of this app, so the browser has to load it. */
const SIGN_IN_PREFIX = '/auth/';
const SLOW_AFTER_MS = 3000;

/** State of an enhanced form: blocks double submits and keeps the page when the network fails. */
export class FormStatus {
	pending = $state(false);
	/** The request is taking long, usually because the database is resuming. */
	slow = $state(false);
	message = $state('');

	/** Pass to `use:enhance`. */
	submit(options: { reset?: boolean; onSuccess?: () => void; onFailure?: (code: unknown) => void } = {}): SubmitFunction {
		return ({ cancel }) => {
			if (this.pending) return cancel();
			this.pending = true;
			this.message = '';
			const timer = setTimeout(() => (this.slow = true), SLOW_AFTER_MS);
			return async ({ result, update }) => {
				clearTimeout(timer);
				this.pending = false;
				this.slow = false;
				if (result.type === 'error') {
					this.message = result.status ? (result.error.message ?? CONNECTION_LOST) : CONNECTION_LOST;
					options.onFailure?.(undefined);
					return;
				}
				if (result.type === 'failure') {
					this.message = String(result.data?.message ?? 'That did not work. Try again.');
					options.onFailure?.(result.data?.code);
					return;
				}
				if (result.type === 'redirect' && result.location.startsWith(SIGN_IN_PREFIX)) {
					this.pending = true;
					window.location.assign(result.location);
					return;
				}
				options.onSuccess?.();
				await update({ reset: options.reset ?? true });
			};
		};
	}
}
