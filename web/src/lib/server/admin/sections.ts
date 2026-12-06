import type { AdminConfig } from '../config';

export interface Section {
	href: string;
	label: string;
}

/** Admin pages whose settings are present. */
export function sections(config: AdminConfig): Section[] {
	const available: [boolean, Section][] = [
		[true, { href: '/admin', label: 'Moderation' }],
		[Boolean(config.ecsCluster || config.auroraCluster), { href: '/admin/infrastructure', label: 'Infrastructure' }],
		[Boolean(config.appConfigApplication && config.appConfigEnvironment), { href: '/admin/config', label: 'Flags and plans' }],
		[Boolean(config.gameLoopArn || config.publishStateMachineArn), { href: '/admin/workflows', label: 'Workflows' }],
		[Boolean(config.backupVault), { href: '/admin/backups', label: 'Backups' }],
		[Boolean(config.activityTable), { href: '/admin/activity', label: 'Activity' }]
	];
	return available.filter(([visible]) => visible).map(([, section]) => section);
}
