import type { Session } from '#lib/server/session.ts';

declare global {
	namespace App {
		interface Locals {
			session: Session | null;
			/** The session could not be checked, so it is unknown whether the user is signed in. */
			sessionUnavailable: boolean;
		}
	}
}
