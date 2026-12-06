import type { Question } from '#lib/types.ts';

function isQuestion(value: unknown): value is Question {
	if (typeof value !== 'object' || value === null) return false;
	const { text, options, correctOption, imageKey } = value as Record<string, unknown>;
	return (
		typeof text === 'string' &&
		Array.isArray(options) &&
		options.every((option) => typeof option === 'string') &&
		Number.isInteger(correctOption) &&
		(imageKey === undefined || imageKey === null || typeof imageKey === 'string')
	);
}

/** Questions sent by the editor; the library service checks their content. */
export function parseQuestions(json: string): Question[] | null {
	try {
		const value: unknown = JSON.parse(json);
		if (!Array.isArray(value) || !value.every(isQuestion)) return null;
		return value.map(({ text, options, correctOption, imageKey }) => ({
			text,
			options,
			correctOption,
			imageKey: imageKey ?? null
		}));
	} catch {
		return null;
	}
}
