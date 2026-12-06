import { error } from '@sveltejs/kit';
import * as infrastructure from '#lib/server/admin/infrastructure.ts';
import { panel } from '#lib/server/admin/panel.ts';
import { app } from '#lib/server/app.ts';
import { requireAdmin } from '#lib/server/responses.ts';

export function load({ locals }) {
	requireAdmin(locals);
	const { ecsCluster, auroraCluster } = app.config.admin;
	if (!ecsCluster && !auroraCluster) error(404, 'Not found.');
	return {
		cluster: ecsCluster
			? {
					services: panel(() => infrastructure.serviceOverview(ecsCluster)),
					targets: panel(() => infrastructure.targetHealth(ecsCluster)),
					zones: panel(() => infrastructure.zoneMetrics(ecsCluster)),
					scaling: panel(() => infrastructure.scalingActivities(ecsCluster)),
					alarms: panel(() => infrastructure.alarms())
				}
			: null,
		database: auroraCluster ? { instances: panel(() => infrastructure.databaseInstances(auroraCluster)) } : null
	};
}
