//! Calls to the `hosts` service, on behalf of the signed-in host.

use anyhow::anyhow;
use common::error::{ApiError, ApiResult};
use common::settings::{PlanLimits, Resilience, Settings};
use common::upstream;
use reqwest::{Response, StatusCode};
use serde::Deserialize;
use serde_json::json;
use uuid::Uuid;

#[derive(Deserialize)]
struct Plan {
    limits: PlanLimits,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Profile {
    display_name: String,
}

#[derive(Debug, Clone)]
pub struct Hosts {
    http: reqwest::Client,
    settings: Settings,
    url: String,
}

impl Hosts {
    pub fn new(http: reqwest::Client, settings: Settings, url: String) -> Self {
        Self { http, settings, url }
    }

    pub async fn limits(&self, token: &str) -> ApiResult<PlanLimits> {
        let response = self.get(&format!("{}/me/plan", self.url), token).await?;
        Ok(success(response).await?.json::<Plan>().await.map_err(unavailable)?.limits)
    }

    pub async fn display_name(&self, token: &str) -> ApiResult<String> {
        let response = self.get(&format!("{}/me", self.url), token).await?;
        Ok(success(response).await?.json::<Profile>().await.map_err(unavailable)?.display_name)
    }

    pub async fn use_publish_quota(&self, token: &str, submission_id: Uuid) -> ApiResult<()> {
        let body = json!({ "submissionId": submission_id });
        let request = self.http.post(format!("{}/me/publish-usage", self.url)).json(&body).bearer_auth(token);
        let response = upstream::send(request, &self.settings.get::<Resilience>().await).await.map_err(unavailable)?;
        if response.status() == StatusCode::CONFLICT {
            return Err(ApiError::conflict("publish_quota_used", "the monthly publish quota is used up"));
        }
        success(response).await.map(drop)
    }

    async fn get(&self, url: &str, token: &str) -> ApiResult<Response> {
        let request = self.http.get(url).bearer_auth(token);
        upstream::send_idempotent(request, &self.settings.get::<Resilience>().await).await.map_err(unavailable)
    }
}

async fn success(response: Response) -> ApiResult<Response> {
    let status = response.status();
    if status.is_success() { Ok(response) } else { Err(ApiError::Unavailable(anyhow!("hosts returned {status}"))) }
}

fn unavailable(error: reqwest::Error) -> ApiError {
    ApiError::Unavailable(error.into())
}
