//! Who moves submissions through moderation: the Step Functions workflow on AWS, or the admins directly.

use std::collections::BTreeSet;
use std::time::Duration;

use anyhow::{Context, bail};
use aws_sdk_sfn::operation::start_execution::StartExecutionError;
use common::quiz::Question;
use common::task_token::TaskTokens;
use serde_json::json;
use uuid::Uuid;

use crate::templates::{Decision, Submitted, Templates, Undelivered};

const FIRST_ATTEMPT: i32 = 1;
const DELIVERY_TIMEOUT: Duration = Duration::from_secs(20);

/// Table, column, database, user or its permissions do not exist before the first migration.
const SCHEMA_MISSING: [&str; 6] = ["42P01", "42703", "3D000", "28000", "28P01", "42501"];

#[derive(Debug, Clone)]
pub enum Workflow {
    Aws(Publishing),
    Local,
}

/// The publishing workflow. Executions are named after submission and attempt, so each attempt runs once.
#[derive(Debug, Clone)]
pub struct Publishing {
    client: aws_sdk_sfn::Client,
    state_machine: String,
    templates: Templates,
    pub tasks: TaskTokens,
}

impl Publishing {
    pub fn new(client: aws_sdk_sfn::Client, state_machine: String, templates: Templates) -> Self {
        let tasks = TaskTokens::new(client.clone());
        Self { client, state_machine, templates, tasks }
    }

    /// Starts the workflow of a new submission, unless it has been started before.
    pub async fn start_first(&self, id: Uuid) -> anyhow::Result<()> {
        match self.templates.submitted(id).await? {
            Some(submission) if submission.attempt < FIRST_ATTEMPT => {
                self.execute(id, &submission, FIRST_ATTEMPT, false).await?;
                self.templates.mark_started(id, FIRST_ATTEMPT).await?;
                Ok(())
            }
            _ => Ok(()),
        }
    }

    /// Makes up for everything that was interrupted: starts, automated checks and decisions.
    pub async fn sweep(&self) -> anyhow::Result<()> {
        match self.recover().await {
            Err(error) if is_schema_missing(&error) => {
                tracing::warn!(error = format!("{error:#}"), "nothing to sweep, the database is not migrated yet");
                Ok(())
            }
            result => result,
        }
    }

    async fn recover(&self) -> anyhow::Result<()> {
        let mut result = Ok(());
        for id in self.templates.unstarted().await? {
            if let Err(error) = self.start_first(id).await {
                tracing::error!(submission = %id, error = format!("{error:#}"), "starting the workflow failed");
                result = Err(error);
            }
        }
        for id in self.templates.undelivered().await? {
            if let Err(error) = self.deliver(id).await {
                tracing::error!(submission = %id, error = format!("{error:#}"), "delivering a decision failed");
                result = Err(error);
            }
        }
        let abandoned = self.templates.queue_abandoned().await?;
        if abandoned > 0 {
            tracing::warn!(abandoned, "queued submissions whose checks have not ended");
        }
        result
    }

    /// Stores a decision and passes it on, or takes it back. Returns false if there is nothing to decide.
    /// Must run to its end even if the caller has gone.
    pub async fn decide(&self, id: Uuid, decision: &Decision) -> anyhow::Result<bool> {
        let Some(decided_at) = self.templates.decide(id, decision).await? else {
            return Ok(false);
        };
        let delivered = match tokio::time::timeout(DELIVERY_TIMEOUT, self.deliver(id)).await {
            Ok(delivered) => delivered,
            Err(timeout) => Err(timeout.into()),
        };
        if let Err(error) = delivered {
            self.templates.undo_decision(id, decision, decided_at).await?;
            return Err(error);
        }
        Ok(true)
    }

    /// Passes a stored decision to the workflow; a workflow that no longer waits is started again.
    async fn deliver(&self, id: Uuid) -> anyhow::Result<()> {
        let delivery = match self.templates.lock_decision(id).await? {
            Undelivered::Locked(delivery) => delivery,
            Undelivered::Nothing => return Ok(()),
            Undelivered::TakenBack => bail!("the decision has been taken back"),
        };
        let mut started = None;
        let waited = match &delivery.task_token {
            Some(token) => self.tasks.succeed(token, &json!(delivery.decision)).await?,
            None => false,
        };
        if !waited {
            let attempt = delivery.submission.attempt + 1;
            self.execute(id, &delivery.submission, attempt, true).await?;
            started = Some(attempt);
        }
        delivery.finish(started).await?;
        Ok(())
    }

    /// Starts an execution, unless it exists already.
    async fn execute(&self, id: Uuid, submission: &Submitted, attempt: i32, skip_checks: bool) -> anyhow::Result<()> {
        let input = json!({
            "submissionId": id,
            "attempt": attempt,
            "skipChecks": skip_checks,
            "texts": texts(submission),
            "imageKeys": image_keys(&submission.questions),
        });
        let request = self
            .client
            .start_execution()
            .state_machine_arn(&self.state_machine)
            .name(format!("{id}-{attempt}"))
            .input(input.to_string());
        match request.send().await {
            Ok(_) => Ok(()),
            Err(error) if matches!(error.as_service_error(), Some(StartExecutionError::ExecutionAlreadyExists(_))) => {
                Ok(())
            }
            Err(error) => Err(error).context("starting the publishing workflow"),
        }
    }
}

fn is_schema_missing(error: &anyhow::Error) -> bool {
    let Some(sqlx::Error::Database(error)) = error.downcast_ref() else { return false };
    error.code().is_some_and(|code| SCHEMA_MISSING.contains(&code.as_ref()))
}

/// Everything in a submission that becomes public.
fn texts(submission: &Submitted) -> Vec<&str> {
    let mut texts = vec![submission.author_name.as_str(), &submission.title, &submission.description];
    for question in submission.questions.iter() {
        texts.push(&question.text);
        texts.extend(question.options.iter().map(String::as_str));
    }
    texts
}

fn image_keys(questions: &[Question]) -> BTreeSet<&str> {
    questions.iter().filter_map(|question| question.image_key.as_deref()).collect()
}
