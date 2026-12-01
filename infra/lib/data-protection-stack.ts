import { Duration, RemovalPolicy, Stack, StackProps, Tags } from 'aws-cdk-lib';
import * as backup from 'aws-cdk-lib/aws-backup';
import * as events from 'aws-cdk-lib/aws-events';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as rds from 'aws-cdk-lib/aws-rds';
import { Construct } from 'constructs';
import { AURORA_POINT_IN_TIME_RETENTION_DAYS, BACKUP_CONTINUOUS_TAG, BACKUP_DAILY_TAG } from './backup-settings';

const VAULT_NAME = 'quizhub';
const DAILY_RETENTION = Duration.days(35);
const CONTINUOUS_RETENTION = Duration.days(AURORA_POINT_IN_TIME_RETENTION_DAYS);
const LOCK_MIN_RETENTION = Duration.days(7);
const BACKUP_TIME = events.Schedule.cron({ hour: '5', minute: '0' });
const RESTORE_TEST_PLAN_NAME = 'quizhub_monthly';
/** First day of each month, after that day's backup window. */
const RESTORE_TEST_SCHEDULE = 'cron(0 14 1 * ? *)';
const RESTORE_TEST_WINDOW_DAYS = 7;

export interface DataProtectionStackProps extends StackProps {
  /** Where restore tests place the temporary Aurora cluster. */
  readonly auroraSubnetGroup: rds.ISubnetGroup;
}

/** Permanent: backup vault, backup plans, restore tests. */
export class DataProtectionStack extends Stack {
  constructor(scope: Construct, id: string, props: DataProtectionStackProps) {
    super(scope, id, props);
    Tags.of(this).add('lifetime', 'permanent');

    // No `changeableFor`: it would switch the lock to compliance mode, which cannot be undone.
    const vault = new backup.BackupVault(this, 'Vault', {
      backupVaultName: VAULT_NAME,
      lockConfiguration: { minRetention: LOCK_MIN_RETENTION },
      removalPolicy: RemovalPolicy.RETAIN,
    });

    const backupRole = this.backupServiceRole('BackupRole', 'AWSBackupServiceRolePolicyForBackup');

    this.plan('DailyPlan', vault, backupRole, BACKUP_DAILY_TAG, { deleteAfter: DAILY_RETENTION });
    // A separate plan, because resources without continuous support would get a second daily snapshot.
    this.plan('ContinuousPlan', vault, backupRole, BACKUP_CONTINUOUS_TAG, {
      deleteAfter: CONTINUOUS_RETENTION,
      enableContinuousBackup: true,
    });

    const restoreRole = this.backupServiceRole('RestoreRole', 'AWSBackupServiceRolePolicyForRestores');
    const restoreTest = new backup.CfnRestoreTestingPlan(this, 'RestoreTest', {
      restoreTestingPlanName: RESTORE_TEST_PLAN_NAME,
      scheduleExpression: RESTORE_TEST_SCHEDULE,
      recoveryPointSelection: {
        algorithm: 'LATEST_WITHIN_WINDOW',
        includeVaults: [vault.backupVaultArn],
        recoveryPointTypes: ['SNAPSHOT'],
        selectionWindowDays: RESTORE_TEST_WINDOW_DAYS,
      },
    });

    const restoreSelection = (type: string, restoreMetadataOverrides?: Record<string, string>) => {
      const selection = new backup.CfnRestoreTestingSelection(this, `RestoreTest${type}`, {
        restoreTestingPlanName: restoreTest.restoreTestingPlanName,
        restoreTestingSelectionName: type,
        protectedResourceType: type,
        protectedResourceArns: ['*'],
        protectedResourceConditions: {
          stringEquals: [{ key: `aws:ResourceTag/${BACKUP_DAILY_TAG.key}`, value: BACKUP_DAILY_TAG.value }],
        },
        iamRoleArn: restoreRole.roleArn,
        restoreMetadataOverrides,
      });
      selection.addResourceDependency(restoreTest);
    };
    restoreSelection('DynamoDB');
    restoreSelection('Aurora', { dbSubnetGroupName: props.auroraSubnetGroup.subnetGroupName });
  }

  private backupServiceRole(id: string, managedPolicy: string) {
    return new iam.Role(this, id, {
      assumedBy: new iam.ServicePrincipal('backup.amazonaws.com'),
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName(`service-role/${managedPolicy}`)],
    });
  }

  private plan(
    id: string,
    vault: backup.BackupVault,
    role: iam.Role,
    tag: { readonly key: string; readonly value: string },
    rule: Pick<backup.BackupPlanRuleProps, 'deleteAfter' | 'enableContinuousBackup'>,
  ) {
    const plan = new backup.BackupPlan(this, id, {
      backupVault: vault,
      backupPlanRules: [
        new backup.BackupPlanRule({ scheduleExpression: BACKUP_TIME, ...rule }),
      ],
    });
    plan.addSelection('Tagged', {
      resources: [backup.BackupResource.fromTag(tag.key, tag.value)],
      role,
      disableDefaultBackupPolicy: true,
    });
  }
}
