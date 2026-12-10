import { app } from '#lib/server/app.ts';

export async function load({ locals, url }) {
	// Reading the URL reruns this load on every navigation, so the maintenance banner follows the flag.
	void url.pathname;
	const { session } = locals;
	return {
		user: session ? { email: session.email, isAdmin: session.isAdmin } : null,
		server: app.identity,
		maintenance: await app.features.isEnabled('maintenance_banner')
	};
}
