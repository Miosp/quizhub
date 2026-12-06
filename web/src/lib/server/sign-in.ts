import { timingSafeEqual } from 'node:crypto';
import type { LoginAttempt } from './oidc';

/** True if the callback belongs to the sign-in that this browser started. */
export function matchesState(attempt: LoginAttempt, state: string | null): boolean {
	const expected = Buffer.from(attempt.state);
	const actual = Buffer.from(state ?? '');
	return expected.length === actual.length && timingSafeEqual(expected, actual);
}
