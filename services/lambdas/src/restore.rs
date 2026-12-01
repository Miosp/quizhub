//! Validates restore tests of DynamoDB backups.

use anyhow::Context;
use aws_sdk_backup::types::RestoreValidationStatus;
use aws_sdk_dynamodb::operation::scan::ScanError;
use serde::Deserialize;

const COMPLETED: &str = "COMPLETED";
const DYNAMODB: &str = "DynamoDB";
const TEST_TABLE_PREFIX: &str = "awsbackup-restore-test-";

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreJob {
    pub restore_job_id: String,
    pub resource_type: String,
    pub status: String,
    pub created_resource_arn: Option<String>,
    pub source_resource_arn: Option<String>,
    pub restore_testing_plan_arn: Option<String>,
}

impl RestoreJob {
    /// Restored table of a finished restore test.
    fn tested_table(&self) -> Option<&str> {
        let table = table_name(self.created_resource_arn.as_deref()?)?;
        let is_test = self.restore_testing_plan_arn.is_some() || table.starts_with(TEST_TABLE_PREFIX);
        (is_test && self.status == COMPLETED && self.resource_type == DYNAMODB).then_some(table)
    }
}

pub async fn validate(
    dynamodb: &aws_sdk_dynamodb::Client,
    backup: &aws_sdk_backup::Client,
    job: RestoreJob,
) -> anyhow::Result<()> {
    let Some(table) = job.tested_table() else {
        tracing::info!(job = job.restore_job_id, "not a finished restore test of a table");
        return Ok(());
    };
    let (status, message) = check(dynamodb, table, &job).await?;
    tracing::info!(table, status = status.as_str(), message, "restore test checked");
    let request = backup.put_restore_validation_result().restore_job_id(&job.restore_job_id);
    request.validation_status(status).validation_status_message(message).send().await?;
    Ok(())
}

/// Errors that may go away are returned, so that they do not decide about the restore test.
async fn check(
    client: &aws_sdk_dynamodb::Client,
    table: &str,
    job: &RestoreJob,
) -> anyhow::Result<(RestoreValidationStatus, &'static str)> {
    let source = job.source_resource_arn.as_deref().and_then(table_name);
    Ok(match has_items(client, table).await? {
        None => (RestoreValidationStatus::Failed, "the restored table does not exist"),
        Some(true) => (RestoreValidationStatus::Successful, "the restored table is readable and has items"),
        Some(false) => match source {
            Some(source) if has_items(client, source).await? == Some(false) => {
                (RestoreValidationStatus::Successful, "the restored table is readable; it is empty like its source")
            }
            _ => (RestoreValidationStatus::Failed, "the restored table is empty, but its source is not"),
        },
    })
}

/// `None` if there is no such table.
async fn has_items(client: &aws_sdk_dynamodb::Client, table: &str) -> anyhow::Result<Option<bool>> {
    match client.scan().table_name(table).limit(1).send().await {
        Ok(output) => Ok(Some(output.count() > 0)),
        Err(error) if matches!(error.as_service_error(), Some(ScanError::ResourceNotFoundException(_))) => Ok(None),
        Err(error) => Err(error).with_context(|| format!("reading table {table}")),
    }
}

fn table_name(arn: &str) -> Option<&str> {
    arn.split_once(":table/").map(|(_, table)| table)
}
