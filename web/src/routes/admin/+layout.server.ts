import { sections } from '#lib/server/admin/sections.ts';
import { app } from '#lib/server/app.ts';
import { requireAdmin } from '#lib/server/responses.ts';

export function load({ locals }) {
	requireAdmin(locals);
	return { sections: sections(app.config.admin) };
}
