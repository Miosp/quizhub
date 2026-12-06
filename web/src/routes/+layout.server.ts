import { app } from '#lib/server/app.ts';

export function load({ locals }) {
	const { session } = locals;
	return {
		user: session ? { email: session.email, isAdmin: session.isAdmin } : null,
		server: app.identity
	};
}
