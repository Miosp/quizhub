export const BACKUP_DAILY_TAG = { key: 'backup', value: 'daily' } as const;

/**
 * The cluster's own point-in-time recovery. The free account plan rejects anything longer than one
 * day, which is also shorter than the vault lock allows, so AWS Backup keeps no continuous backups.
 */
export const AURORA_POINT_IN_TIME_RETENTION_DAYS = 1;
