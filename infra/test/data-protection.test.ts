import { Match, Template } from 'aws-cdk-lib/assertions';
import { CONFIG } from '../lib/config';
import { DataProtectionStack } from '../lib/data-protection-stack';
import {
  ALL_DEPLOYED,
  NO_ARTIFACTS,
  actionsOf,
  expectTagged,
  identityStatements,
  lambdaArtifacts,
  synthStacks,
  templateOf,
} from './fixtures';

const template = templateOf('DataProtection');

const planRuleTaggedWith = (tagKey: string) => {
  const [selection] = Object.values(template.findResources('AWS::Backup::BackupSelection')).filter(
    ({ Properties }) => Properties.BackupSelection.ListOfTags[0].ConditionKey === tagKey,
  );
  const planId = selection.Properties.BackupPlanId['Fn::GetAtt'][0];
  return template.findResources('AWS::Backup::BackupPlan')[planId].Properties.BackupPlan.BackupPlanRule;
};

test('vault is retained and locked in governance mode', () => {
  template.hasResource('AWS::Backup::BackupVault', {
    DeletionPolicy: 'Retain',
    UpdateReplacePolicy: 'Retain',
    Properties: { LockConfiguration: { MinRetentionDays: 7, ChangeableForDays: Match.absent() } },
  });
});

test('resources tagged backup=daily are backed up daily for 35 days', () => {
  expect(planRuleTaggedWith('backup')).toEqual([
    expect.objectContaining({
      ScheduleExpression: 'cron(0 5 * * ? *)',
      Lifecycle: { DeleteAfterDays: 35 },
    }),
  ]);
});

test('no backup is kept for less time than the vault lock requires', () => {
  const [vault] = Object.values(template.findResources('AWS::Backup::BackupVault'));
  const minimum = vault.Properties.LockConfiguration.MinRetentionDays;
  const rules = Object.values(template.findResources('AWS::Backup::BackupPlan')).flatMap(
    ({ Properties }) => Properties.BackupPlan.BackupPlanRule,
  );
  expect(rules.length).toBeGreaterThan(0);
  for (const rule of rules) expect(rule.Lifecycle.DeleteAfterDays).toBeGreaterThanOrEqual(minimum);
});

test('there are no continuous backups', () => {
  for (const { Properties } of Object.values(template.findResources('AWS::Backup::BackupPlan'))) {
    for (const rule of Properties.BackupPlan.BackupPlanRule) expect(rule.EnableContinuousBackup).toBeUndefined();
  }
});

test('selections match by tag value', () => {
  for (const [ConditionKey, ConditionValue] of [
    ['backup', 'daily'],
  ]) {
    template.hasResourceProperties('AWS::Backup::BackupSelection', {
      BackupSelection: { ListOfTags: [{ ConditionKey, ConditionType: 'STRINGEQUALS', ConditionValue }] },
    });
  }
});

test('restore tests run every week from this vault', () => {
  template.hasResourceProperties('AWS::Backup::RestoreTestingPlan', {
    ScheduleExpression: 'cron(0 14 ? * THU *)',
    StartWindowHours: 1,
    RecoveryPointSelection: {
      Algorithm: 'LATEST_WITHIN_WINDOW',
      RecoveryPointTypes: ['SNAPSHOT'],
      IncludeVaults: [{ 'Fn::GetAtt': [Match.stringLikeRegexp('^Vault'), 'BackupVaultArn'] }],
    },
  });
});

test.each(['DynamoDB'])('%s restore test selects resources tagged backup=daily', (type) => {
  template.hasResourceProperties('AWS::Backup::RestoreTestingSelection', {
    ProtectedResourceType: type,
    ProtectedResourceConditions: { StringEquals: [{ Key: 'aws:ResourceTag/backup', Value: 'daily' }] },
  });
});

test('only DynamoDB has restore tests, because the free plan cannot restore Aurora snapshots', () => {
  const selections = Object.values(template.findResources('AWS::Backup::RestoreTestingSelection'));
  expect(selections.map(({ Properties }) => Properties.ProtectedResourceType)).toEqual(['DynamoDB']);
});

describe('restore validator', () => {
  const withValidator = (artifactsDir: string) => {
    const app = synthStacks(ALL_DEPLOYED);
    return Template.fromStack(
      new DataProtectionStack(app, 'WithValidator', {
        env: { account: CONFIG.account, region: CONFIG.region },
        artifactsDir,
      }),
    );
  };

  test('is the only function', () => {
    template.resourceCountIs('AWS::Lambda::Function', 1);
  });

  test('reacts to completed restore tests of this plan', () => {
    withValidator(NO_ARTIFACTS).hasResourceProperties('AWS::Events::Rule', {
      EventPattern: {
        source: ['aws.backup'],
        'detail-type': ['Restore Job State Change'],
        detail: {
          status: ['COMPLETED'],
          resourceType: ['DynamoDB'],
          restoreTestingPlanArn: [{ 'Fn::GetAtt': ['RestoreTest', 'RestoreTestingPlanArn'] }],
        },
      },
    });
  });

  test('may only read the tables and report a result', () => {
    const actions = identityStatements(withValidator(NO_ARTIFACTS)).flatMap(actionsOf);
    expect(actions.sort()).toEqual([
      'backup:PutRestoreValidationResult',
      'dynamodb:Scan',
      'logs:CreateLogStream',
      'logs:PutLogEvents',
    ]);
  });

  test('cannot be deployed without its binary', () => {
    const blocker = 'DeployBlockedMissingLambdaBinaries';
    expect(withValidator(NO_ARTIFACTS).findParameters(blocker)).toHaveProperty(blocker);
    const complete = lambdaArtifacts(['restore-validator']);
    expect(withValidator(complete).findParameters(blocker)).toEqual({});
  });
});

test.each([
  ['AWS::Backup::BackupVault', 'BackupVaultTags'],
  ['AWS::Backup::BackupPlan', 'BackupPlanTags'],
  ['AWS::Backup::RestoreTestingPlan', 'Tags'],
  ['AWS::IAM::Role', 'Tags'],
])('every %s is tagged lifetime=permanent', (type, tagProperty) => {
  expectTagged(template, type, { lifetime: 'permanent' }, tagProperty);
});

test('template snapshot', () => {
  expect(template.toJSON()).toMatchSnapshot();
});
