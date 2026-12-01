//! Commands from the workflow and the scheduler, received from SQS at least once.

use std::time::Duration;

use anyhow::Context;
use aws_sdk_sqs::types::Message;
use common::results::NewResult;
use common::settings::{GameSettings, Settings};
use futures::future::join_all;
use rand::RngExt;
use serde::Deserialize;
use serde_json::json;
use tokio::sync::watch;
use uuid::Uuid;

use crate::results::Results;
use crate::templates::{Queued, ReviewTask, Templates};
use crate::workflow::Publishing;

/// Short enough for the last poll and its messages to finish while the service drains.
const POLL_SECONDS: i32 = 10;
const BATCH_SIZE: i32 = 10;
/// Ends a poll whose connection has died unnoticed.
const RECEIVE_TIMEOUT: Duration = Duration::from_secs(20);
const RETRY_DELAY: Duration = Duration::from_secs(5);

const INJECTED_FAILURE: &str = "InjectedFailure";
const NOT_IN_REVIEW: &str = "NotInReview";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Request {
    task_token: Option<String>,
    #[serde(flatten)]
    command: Command,
}

#[derive(Deserialize)]
#[serde(tag = "command", content = "payload")]
enum Command {
    DuplicateCheck(Target),
    QueueForReview(Attempt),
    Reject(Rejection),
    MarkPublished(Target),
    ReturnToQueue(Attempt),
    RecordResult(NewResult),
    Sweep {},
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Target {
    submission_id: Uuid,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Attempt {
    submission_id: Uuid,
    attempt: i32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Rejection {
    submission_id: Uuid,
    reason: String,
}

#[derive(Debug, Clone)]
pub struct Consumer {
    pub queue: aws_sdk_sqs::Client,
    pub queue_url: String,
    pub templates: Templates,
    pub results: Results,
    pub publishing: Publishing,
    pub settings: Settings,
}

impl Consumer {
    /// Handles messages until `stopped` becomes true. The last poll is not cut off, as its messages would
    /// otherwise stay invisible for a while.
    pub async fn run(&self, stopped: watch::Receiver<bool>) {
        while !*stopped.borrow() {
            if let Err(error) = self.poll().await {
                tracing::error!(error = format!("{error:#}"), "receiving commands failed");
                tokio::time::sleep(RETRY_DELAY).await;
            }
        }
    }

    pub async fn poll(&self) -> anyhow::Result<()> {
        let request = self.queue.receive_message().queue_url(&self.queue_url);
        let request = request.wait_time_seconds(POLL_SECONDS).max_number_of_messages(BATCH_SIZE).send();
        let output = tokio::time::timeout(RECEIVE_TIMEOUT, request).await.context("SQS does not answer")??;
        join_all(output.messages().iter().map(|message| self.process(message))).await;
        Ok(())
    }

    /// A message that fails stays in the queue and is received again.
    async fn process(&self, message: &Message) {
        if let Err(error) = self.handle_and_delete(message).await {
            tracing::error!(message = message.message_id(), error = format!("{error:#}"), "command failed");
        }
    }

    async fn handle_and_delete(&self, message: &Message) -> anyhow::Result<()> {
        self.handle(message.body().unwrap_or_default()).await?;
        let receipt = message.receipt_handle().context("message has no receipt handle")?;
        self.queue.delete_message().queue_url(&self.queue_url).receipt_handle(receipt).send().await?;
        Ok(())
    }

    pub async fn handle(&self, body: &str) -> anyhow::Result<()> {
        let request: Request = serde_json::from_str(body).context("unknown command")?;
        let token = request.task_token.as_deref().context("task token is missing");
        let tasks = &self.publishing.tasks;
        match request.command {
            Command::DuplicateCheck(target) => {
                let duplicate = self.templates.duplicate_of(target.submission_id).await?;
                tasks.succeed(token?, &json!({ "duplicateOf": duplicate })).await?;
            }
            Command::QueueForReview(target) => {
                let token = token?;
                let task = ReviewTask { attempt: target.attempt, token };
                match self.templates.queue_for_review(target.submission_id, Some(task)).await? {
                    Queued::Waiting => {}
                    Queued::Decided(decision) => {
                        tasks.succeed(token, &json!(decision)).await?;
                    }
                    Queued::Refused => {
                        tasks
                            .fail(token, NOT_IN_REVIEW, "the submission is decided, missing or in a newer attempt")
                            .await?;
                    }
                }
            }
            Command::Reject(rejection) => {
                let token = token?;
                self.templates.reject(rejection.submission_id, &rejection.reason).await?;
                let published = self.templates.is_published(rejection.submission_id).await?;
                let status = if published { "published" } else { "rejected" };
                tasks.succeed(token, &json!({ "status": status })).await?;
            }
            Command::MarkPublished(target) => self.mark_published(target.submission_id, token?).await?,
            Command::ReturnToQueue(target) => {
                let token = token?;
                let changed = self.templates.return_to_queue(target.submission_id, target.attempt).await?;
                tasks.succeed(token, &json!({ "changed": changed })).await?;
            }
            Command::RecordResult(result) => {
                self.results.record(&result).await?;
            }
            Command::Sweep {} => self.publishing.sweep().await?,
        }
        Ok(())
    }

    async fn mark_published(&self, id: Uuid, token: &str) -> anyhow::Result<()> {
        let tasks = &self.publishing.tasks;
        let failure_rate = self.settings.get::<GameSettings>().await.publish_failure_rate;
        if rand::rng().random::<f64>() < failure_rate {
            tasks.fail(token, INJECTED_FAILURE, "publish_failure_rate triggered").await?;
        } else if self.templates.mark_published(id).await? {
            tasks.succeed(token, &json!({})).await?;
        } else {
            tasks.fail(token, NOT_IN_REVIEW, "the submission is not in review").await?;
        }
        Ok(())
    }
}
