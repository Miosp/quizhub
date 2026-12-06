import { error } from '@sveltejs/kit';
import { panel } from '#lib/server/admin/panel.ts';
import { executions } from '#lib/server/admin/workflows.ts';
import { app } from '#lib/server/app.ts';
import { requireAdmin } from '#lib/server/responses.ts';

export function load({ locals }) {
	requireAdmin(locals);
	const { gameLoopArn, publishStateMachineArn } = app.config.admin;
	if (!gameLoopArn && !publishStateMachineArn) error(404, 'Not found.');
	const workflow = (title: string, arn: string | undefined) => (arn ? [{ title, executions: panel(() => executions(arn)) }] : []);
	return { workflows: [...workflow('Game loop', gameLoopArn), ...workflow('Publish template', publishStateMachineArn)] };
}
