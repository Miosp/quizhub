//! Calls to the `hosts` service, on behalf of the signed-in host.

use std::time::Duration;

use anyhow::anyhow;
use common::error::{ApiError, ApiResult};
use common::settings::PlanLimits;
use reqwest::{RequestBuilder, Response, StatusCode};
use serde::Deserialize;
use serde_json::json;
use uuid::Uuid;

const REQUEST_TIMEOUT: Duration = Duration::from_secs(2);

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
    url: String,
}

impl Hosts {
    pub fn new(http: reqwest::Client, url: String) -> Self {
        Self { http, url }
    }

    pub async fn limits(&self, token: &str) -> ApiResult<PlanLimits> {
        let response = send(self.http.get(format!("{}/me/plan", self.url)), token).await?;
        Ok(success(response).await?.json::<Plan>().await.map_err(unavailable)?.limits)
    }

    pub async fn display_name(&self, token: &str) -> ApiResult<String> {
        let response = send(self.http.get(format!("{}/me", self.url)), token).await?;
        Ok(success(response).await?.json::<Profile>().await.map_err(unavailable)?.display_name)
    }

    pub async fn use_publish_quota(&self, token: &str, submission_id: Uuid) -> ApiResult<()> {
        let body = json!({ "submissionId": submission_id });
        let response = send(self.http.post(format!("{}/me/publish-usage", self.url)).json(&body), token).await?;
        if response.status() == StatusCode::CONFLICT {
            return Err(ApiError::conflict("publish_quota_used", "the monthly publish quota is used up"));
        }
        success(response).await.map(drop)
    }
}

async fn send(request: RequestBuilder, token: &str) -> ApiResult<Response> {
    request.bearer_auth(token).timeout(REQUEST_TIMEOUT).send().await.map_err(unavailable)
}

async fn success(response: Response) -> ApiResult<Response> {
    let status = response.status();
    if status.is_success() { Ok(response) } else { Err(ApiError::Unavailable(anyhow!("hosts returned {status}"))) }
}

fn unavailable(error: reqwest::Error) -> ApiError {
    ApiError::Unavailable(error.into())
}
