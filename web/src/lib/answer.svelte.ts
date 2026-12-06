const REQUEST_TIMEOUT_MS = 4000;
const RETRY_BASE_MS = 300;
const RETRY_CAP_MS = 2000;
/** Also sent by proxies while a task is being replaced. */
const TEMPORARY = new Set([502, 503, 504]);

export type AnswerState = 'sending' | 'accepted' | 'failed';

/** The answer to one question. Sending it again is safe: the service keeps the first one. */
export class AnswerSubmission {
	state: AnswerState = $state('sending');
	message = $state('');

	constructor(
		private readonly url: string,
		readonly questionIndex: number,
		readonly option: number,
		private readonly isOpen: () => boolean
	) {}

	async send(): Promise<void> {
		for (let attempt = 0; ; attempt++) {
			const response = await this.#post();
			if (response?.ok) {
				this.state = 'accepted';
				return;
			}
			if (response && !TEMPORARY.has(response.status)) return this.#reject(response);
			if (!this.isOpen()) return this.#fail('Your answer did not get through in time.');
			const delay = Math.random() * Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 2 ** attempt);
			await new Promise((resolve) => setTimeout(resolve, delay));
		}
	}

	async #post(): Promise<Response | null> {
		try {
			return await fetch(this.url, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ questionIndex: this.questionIndex, option: this.option }),
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
			});
		} catch {
			return null;
		}
	}

	async #reject(response: Response): Promise<void> {
		const body = (await response.json().catch(() => null)) as { error?: string; message?: string } | null;
		// The first attempt arrived, only its response got lost.
		if (body?.error === 'already_answered') this.state = 'accepted';
		else this.#fail(body?.message ?? 'The server did not accept your answer. Try again.');
	}

	#fail(message: string): void {
		this.message = message;
		this.state = 'failed';
	}
}
