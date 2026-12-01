//! Which ECS task and Availability Zone this process runs in.

use serde::Deserialize;

const METADATA_URI_VARIABLE: &str = "ECS_CONTAINER_METADATA_URI_V4";
const LOCAL: &str = "local";
const SHORT_TASK_ID_LENGTH: usize = 4;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TaskIdentity {
    pub zone: String,
    pub task: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct TaskMetadata {
    availability_zone: String,
    #[serde(rename = "TaskARN")]
    task_arn: String,
}

impl From<TaskMetadata> for TaskIdentity {
    fn from(metadata: TaskMetadata) -> Self {
        let id = metadata.task_arn.rsplit('/').next().unwrap_or_default();
        Self { zone: metadata.availability_zone, task: id.chars().take(SHORT_TASK_ID_LENGTH).collect() }
    }
}

impl TaskIdentity {
    pub fn local() -> Self {
        Self { zone: LOCAL.into(), task: LOCAL.into() }
    }

    /// Reads the ECS task metadata endpoint; falls back to `local` outside ECS.
    pub async fn detect(http: &reqwest::Client) -> Self {
        let Ok(uri) = std::env::var(METADATA_URI_VARIABLE) else {
            return Self::local();
        };
        match Self::fetch(http, &uri).await {
            Ok(identity) => identity,
            Err(error) => {
                tracing::warn!(%error, "task metadata unavailable");
                Self::local()
            }
        }
    }

    async fn fetch(http: &reqwest::Client, uri: &str) -> reqwest::Result<Self> {
        let response = http.get(format!("{uri}/task")).send().await?.error_for_status()?;
        Ok(response.json::<TaskMetadata>().await?.into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn task_id_is_shortened() {
        let metadata: TaskMetadata = serde_json::from_str(
            r#"{"AvailabilityZone":"eu-central-1b","TaskARN":"arn:aws:ecs:eu-central-1:1:task/quizhub/3f2a99"}"#,
        )
        .unwrap();
        let expected = TaskIdentity { zone: "eu-central-1b".into(), task: "3f2a".into() };
        assert_eq!(TaskIdentity::from(metadata), expected);
    }
}
