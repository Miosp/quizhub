import { randomUuid } from './uuid';

const key = (quizId: string) => `quizhub-submission-${quizId}`;

interface StoredSubmission {
	id: string;
	content: string;
}

function read(stored: string | null): Partial<StoredSubmission> {
	try {
		return JSON.parse(stored ?? '{}');
	} catch {
		return {};
	}
}

/**
 * ID of a publication. Retries of the same content (quiz version, description) reuse it, so that they do not
 * publish twice; changed content is a new publication.
 */
export function submissionIdFor(quizId: string, content: string[], storage: Pick<Storage, 'getItem' | 'setItem'>): string {
	const fingerprint = JSON.stringify(content);
	const stored = read(storage.getItem(key(quizId)));
	if (stored.id && stored.content === fingerprint) return stored.id;
	const id = randomUuid();
	storage.setItem(key(quizId), JSON.stringify({ id, content: fingerprint } satisfies StoredSubmission));
	return id;
}

export function forgetSubmissionId(quizId: string, storage: Pick<Storage, 'removeItem'>): void {
	storage.removeItem(key(quizId));
}
