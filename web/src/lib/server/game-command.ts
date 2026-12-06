export type GameCommand =
	| { action: 'prepare' }
	| { action: 'start' }
	/** Names the wait to skip, so that a late click cannot skip the next one. */
	| { action: 'skip'; phase: 'open' | 'closed'; questionIndex: number };

export function parseCommand(body: unknown): GameCommand | null {
	if (typeof body !== 'object' || body === null) return null;
	const { action, phase, questionIndex } = body as Record<string, unknown>;
	if (action === 'prepare' || action === 'start') return { action };
	if (action !== 'skip' || (phase !== 'open' && phase !== 'closed')) return null;
	if (!Number.isInteger(questionIndex) || (questionIndex as number) < 0) return null;
	return { action, phase, questionIndex: questionIndex as number };
}
