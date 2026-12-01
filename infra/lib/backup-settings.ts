export const BACKUP_DAILY_TAG = { key: 'backup', value: 'daily' } as const;
export const BACKUP_CONTINUOUS_TAG = { key: 'backup-continuous', value: 'enabled' } as const;

/**
 * Shared by the cluster's automated backups and its continuous backups in AWS Backup. If they
 * differ, RDS rejects every later CloudFormation update of the cluster.
 */
export const AURORA_POINT_IN_TIME_RETENTION_DAYS = 7;
