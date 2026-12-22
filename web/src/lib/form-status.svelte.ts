import { applyAction, type SubmitFunction } from '$app/forms';
import { safeRefresh } from './auto-refresh.svelte.ts';

const CONNECTION_LOST = 'No connection. Check your network and try again. Nothing you entered is lost.';
/** Not a page of this app, so the browser has to load it. */
const SIGN_IN_PREFIX = '/auth/';
const SLOW_AFTER_MS = 3000;
const REFRESH_ATTEMPTS = 3;
const REFRESH_RETRY_MS = 1000;

/** Clears the `form` prop, so that the text of an earlier success does not stay. A success would move the focus. */
const forgetLastResult = () => applyAction({ type: 'failure', status: 200, location: window.location.pathname });

/** The page has to show the change, so a short interruption is waited out. */
async function refreshAfterChange() {
	for (let attempt = 1; !(await safeRefresh()) && attempt < REFRESH_ATTEMPTS; attempt++) {
		await new Promise((resolve) => setTimeout(resolve, REFRESH_RETRY_MS));
	}
}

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
			void forgetLastResult();
			const timer = setTimeout(() => (this.slow = true), SLOW_AFTER_MS);
			return async ({ result, update }) => {
				clearTimeout(timer);
				this.slow = false;
				if (result.type === 'redirect' && result.location.startsWith(SIGN_IN_PREFIX)) {
					window.location.assign(result.location);
					return;
				}
				try {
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
					options.onSuccess?.();
					await update({ reset: options.reset ?? true, refreshAll: false });
					if (result.type === 'success') await refreshAfterChange();
				} finally {
					// Until here the buttons belong to the old data.
					this.pending = false;
				}
			};
		};
	}
}
