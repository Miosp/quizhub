//! Requests to other services, with the timeout and retries of the `resilience` profile.

use std::time::Duration;

use tokio::time::Instant;

use reqwest::{RequestBuilder, Response, StatusCode};

use crate::settings::Resilience;

const RETRY_BACKOFF: Duration = Duration::from_millis(100);
const RETRYABLE_STATUSES: [StatusCode; 3] =
    [StatusCode::BAD_GATEWAY, StatusCode::SERVICE_UNAVAILABLE, StatusCode::GATEWAY_TIMEOUT];

/// Sends a request once, with the configured timeout.
pub async fn send(request: RequestBuilder, resilience: &Resilience) -> reqwest::Result<Response> {
    request.timeout(resilience.upstream_timeout()).send().await
}

/// Sends an idempotent request, repeating it after connection and gateway errors. The timeout
/// covers the whole call, retries included, so that callers can rely on it.
pub async fn send_idempotent(request: RequestBuilder, resilience: &Resilience) -> reqwest::Result<Response> {
    let deadline = Instant::now() + resilience.upstream_timeout();
    let mut retry = 0;
    loop {
        let attempt = request.try_clone().expect("idempotent requests have no streamed body");
        let result = attempt.timeout(deadline.saturating_duration_since(Instant::now())).send().await;
        let retryable = match &result {
            Ok(response) => RETRYABLE_STATUSES.contains(&response.status()),
            // A timed-out attempt used up the time of the whole call.
            Err(error) => error.is_connect(),
        };
        retry += 1;
        let backoff = RETRY_BACKOFF * retry;
        if !retryable || retry > resilience.upstream_retries || Instant::now() + backoff >= deadline {
            return result;
        }
        tokio::time::sleep(backoff).await;
    }
}
