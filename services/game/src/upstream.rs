//! Calls to the `library` and `hosts` services, on behalf of the signed-in host.

use anyhow::anyhow;
use common::error::ApiError;
use common::results::NewResult;
use common::settings::{PlanLimits, Resilience, Settings};
use common::upstream;
use reqwest::StatusCode;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

use crate::domain::Question;

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuizSnapshot {
    pub title: String,
    pub source_template_id: Option<String>,
    pub questions: Vec<Question>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct HostPlan {
    pub limits: PlanLimits,
}

#[derive(Debug, Clone)]
pub struct Upstream {
    http: reqwest::Client,
    settings: Settings,
    library_url: String,
    hosts_url: String,
}

impl Upstream {
    pub fn new(http: reqwest::Client, settings: Settings, library_url: String, hosts_url: String) -> Self {
        Self { http, settings, library_url, hosts_url }
    }

    pub async fn quiz(&self, quiz_id: &str, token: &str) -> Result<QuizSnapshot, ApiError> {
        self.get(&format!("{}/quizzes/{quiz_id}", self.library_url), token, "quiz").await
    }

    pub async fn plan(&self, token: &str) -> Result<HostPlan, ApiError> {
        self.get(&format!("{}/me/plan", self.hosts_url), token, "host").await
    }

    pub async fn record_result(&self, result: &NewResult, token: &str) -> anyhow::Result<()> {
        let request = self.http.post(format!("{}/results", self.library_url)).json(result).bearer_auth(token);
        upstream::send(request, &self.settings.get::<Resilience>().await).await?.error_for_status()?;
        Ok(())
    }

    async fn get<T: DeserializeOwned>(&self, url: &str, token: &str, what: &'static str) -> Result<T, ApiError> {
        let request = self.http.get(url).bearer_auth(token);
        let response = upstream::send_idempotent(request, &self.settings.get::<Resilience>().await)
            .await
            .map_err(|error| ApiError::Unavailable(error.into()))?;
        match response.status() {
            StatusCode::NOT_FOUND | StatusCode::FORBIDDEN => Err(ApiError::NotFound(what)),
            status if status.is_success() => response.json().await.map_err(|error| ApiError::Unavailable(error.into())),
            status => Err(ApiError::Unavailable(anyhow!("{url} returned {status}"))),
        }
    }
}
