import { Duration, RemovalPolicy, Stack, StackProps, Tags } from 'aws-cdk-lib';
import * as backup from 'aws-cdk-lib/aws-backup';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as rds from 'aws-cdk-lib/aws-rds';
import { Construct } from 'constructs';
import { AURORA_POINT_IN_TIME_RETENTION_DAYS, BACKUP_CONTINUOUS_TAG, BACKUP_DAILY_TAG } from './backup-settings';
import { BACKUP_VAULT_NAME, TABLE } from './data-names';
import { RustFunction } from './rust-function';

const DAILY_RETENTION = Duration.days(35);
const CONTINUOUS_RETENTION = Duration.days(AURORA_POINT_IN_TIME_RETENTION_DAYS);
const LOCK_MIN_RETENTION = Duration.days(7);
const BACKUP_TIME = events.Schedule.cron({ hour: '5', minute: '0' });
const RESTORE_TEST_PLAN_NAME = 'quizhub_monthly';
/** First day of each month, after that day's backup window. */
const RESTORE_TEST_SCHEDULE = 'cron(0 14 1 * ? *)';
const RESTORE_TEST_WINDOW_DAYS = 7;
const RESTORED_TABLE_PREFIX = 'awsbackup-restore-test-';

export interface DataProtectionStackProps extends StackProps {
  /** Where restore tests place the temporary Aurora cluster. */
  readonly auroraSubnetGroup: rds.ISubnetGroup;
  /** Adds the function that validates restored tables. */
  readonly restoreValidator?: { readonly artifactsDir: string };
}

/** Permanent: backup vault, backup plans, restore tests. */
export class DataProtectionStack extends Stack {
  constructor(scope: Construct, id: string, props: DataProtectionStackProps) {
    super(scope, id, props);
    Tags.of(this).add('lifetime', 'permanent');

    // No `changeableFor`: it would switch the lock to compliance mode, which cannot be undone.
    const vault = new backup.BackupVault(this, 'Vault', {
      backupVaultName: BACKUP_VAULT_NAME,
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
    if (props.restoreValidator) this.restoreValidator(props.restoreValidator.artifactsDir, restoreTest);
    restoreSelection('Aurora', { dbSubnetGroupName: props.auroraSubnetGroup.subnetGroupName });
  }

  /** Reports whether the data of a restored test table is usable. */
  private restoreValidator(artifactsDir: string, plan: backup.CfnRestoreTestingPlan) {
    const validator = new RustFunction(this, 'RestoreValidator', {
      name: 'restore-validator',
      artifactsDir,
    });
    validator.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['dynamodb:Scan'],
        resources: [
          `arn:aws:dynamodb:${this.region}:${this.account}:table/${RESTORED_TABLE_PREFIX}*`,
          `arn:aws:dynamodb:${this.region}:${this.account}:table/${TABLE.game}`,
        ],
      }),
    );
    validator.addToRolePolicy(
      new iam.PolicyStatement({
        // Restore jobs have no ARN that policies could refer to.
        actions: ['backup:PutRestoreValidationResult'],
        resources: ['*'],
      }),
    );
    new events.Rule(this, 'RestoreTestCompleted', {
      eventPattern: {
        source: ['aws.backup'],
        detailType: ['Restore Job State Change'],
        detail: {
          status: ['COMPLETED'],
          resourceType: ['DynamoDB'],
          restoreTestingPlanArn: [plan.attrRestoreTestingPlanArn],
        },
      },
      targets: [new targets.LambdaFunction(validator)],
    });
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
