//! Answers to Step Functions tasks that wait for a token.

use aws_sdk_sfn::Client;
use aws_sdk_sfn::error::ProvideErrorMetadata;
use serde_json::Value;

/// The task was already answered, has timed out or belongs to an execution that no longer exists.
const TASK_GONE: [&str; 3] = ["TaskTimedOut", "TaskDoesNotExist", "InvalidToken"];

#[derive(Debug, Clone)]
pub struct TaskTokens(Client);

impl TaskTokens {
    pub fn new(client: Client) -> Self {
        Self(client)
    }

    /// Returns false if the task no longer waits.
    pub async fn succeed(&self, token: &str, output: &Value) -> anyhow::Result<bool> {
        let request = self.0.send_task_success().task_token(token).output(output.to_string());
        still_waiting(request.send().await)
    }

    /// Returns false if the task no longer waits.
    pub async fn fail(&self, token: &str, error: &str, cause: &str) -> anyhow::Result<bool> {
        still_waiting(self.0.send_task_failure().task_token(token).error(error).cause(cause).send().await)
    }
}

fn still_waiting<T, E>(result: Result<T, E>) -> anyhow::Result<bool>
where
    E: ProvideErrorMetadata + std::error::Error + Send + Sync + 'static,
{
    match result {
        Ok(_) => Ok(true),
        Err(error) if error.code().is_some_and(|code| TASK_GONE.contains(&code)) => Ok(false),
        Err(error) => Err(error.into()),
    }
}
