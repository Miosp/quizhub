import { ListBackupJobsCommand, ListRecoveryPointsByBackupVaultCommand, ListRestoreJobsCommand } from '@aws-sdk/client-backup';
import { aws } from './clients';

const MAX_ROWS = 15;

const resourceName = (arn: string | undefined) => arn?.split(':').slice(5).join(':') ?? '';

export async function backupJobs(vault: string) {
	const { BackupJobs = [] } = await aws.backup.send(new ListBackupJobsCommand({ ByBackupVaultName: vault, MaxResults: MAX_ROWS }));
	return BackupJobs.map((job) => ({
		resource: resourceName(job.ResourceArn),
		state: job.State ?? '',
		createdAt: job.CreationDate?.toISOString() ?? null,
		message: job.StatusMessage ?? ''
	}));
}

export async function restoreJobs() {
	const { RestoreJobs = [] } = await aws.backup.send(new ListRestoreJobsCommand({ MaxResults: MAX_ROWS }));
	return RestoreJobs.map((job) => ({
		resource: resourceName(job.CreatedResourceArn) || (job.ResourceType ?? ''),
		state: job.Status ?? '',
		validation: job.ValidationStatus ?? '-',
		message: job.ValidationStatusMessage ?? job.StatusMessage ?? '',
		createdAt: job.CreationDate?.toISOString() ?? null
	}));
}

export async function recoveryPoints(vault: string) {
	const { RecoveryPoints = [] } = await aws.backup.send(
		new ListRecoveryPointsByBackupVaultCommand({ BackupVaultName: vault, MaxResults: MAX_ROWS })
	);
	return RecoveryPoints.map((point) => ({
		resource: resourceName(point.ResourceArn),
		status: point.Status ?? '',
		createdAt: point.CreationDate?.toISOString() ?? null,
		bytes: point.BackupSizeInBytes ?? null
	}));
}
