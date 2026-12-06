import { error } from '@sveltejs/kit';
import { availableDays, events } from '#lib/server/admin/activity.ts';
import { panel } from '#lib/server/admin/panel.ts';
import { app } from '#lib/server/app.ts';
import { requireAdmin } from '#lib/server/responses.ts';

export function load({ locals, url }) {
	requireAdmin(locals);
	const { activityTable } = app.config.admin;
	if (!activityTable) error(404, 'Not found.');
	const days = availableDays(Date.now());
	const requested = url.searchParams.get('day');
	const day = days.find((candidate) => candidate === requested) ?? days[0] ?? '';
	return { days, day, events: panel(() => events(app.dynamo, activityTable, day)) };
}
