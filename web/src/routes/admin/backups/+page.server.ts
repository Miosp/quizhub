import { error } from '@sveltejs/kit';
import * as backups from '#lib/server/admin/backups.ts';
import { panel } from '#lib/server/admin/panel.ts';
import { app } from '#lib/server/app.ts';
import { requireAdmin } from '#lib/server/responses.ts';

export function load({ locals }) {
	requireAdmin(locals);
	const { backupVault } = app.config.admin;
	if (!backupVault) error(404, 'Not found.');
	return {
		jobs: panel(() => backups.backupJobs(backupVault)),
		restores: panel(() => backups.restoreJobs()),
		points: panel(() => backups.recoveryPoints(backupVault))
	};
}
