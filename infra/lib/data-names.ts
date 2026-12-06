/** Fixed names of the permanent data resources, so that other stacks and CI roles can refer to them. */
export const TABLE = { game: 'game', activity: 'activity', sessions: 'sessions' } as const;

export const AURORA_CLUSTER_ID = 'quizhub';
/** Master user of the cluster; it signs in with IAM, as the express configuration requires. */
export const AURORA_ADMIN_USER = 'postgres';

export const BACKUP_VAULT_NAME = 'quizhub';

export const MEDIA_PREFIX = { uploads: 'uploads/', resized: 'resized/', public: 'public/' } as const;
