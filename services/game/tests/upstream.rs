//! Timeouts and retries of calls to other services, as set in the `resilience` profile.

use std::sync::Arc;
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::Duration;

use axum::http::StatusCode;
use axum::routing::get;
use axum::{Json, Router};
use common::error::ApiError;
use common::results::NewResult;
use common::settings::Settings;
use game::upstream::Upstream;
use serde_json::json;
use testkit::spawn;
use uuid::Uuid;

const RETRIES: u32 = 3;
/// Long enough for every retry of an immediate answer.
const TIMEOUT: Duration = Duration::from_secs(2);
/// Room for scheduling when a call is measured against its timeout.
const MARGIN: Duration = Duration::from_millis(200);

/// An upstream whose library answers every request with `status` after `delay`, counting the requests.
async fn upstream(status: StatusCode, delay: Duration) -> (Upstream, Arc<AtomicU32>) {
    upstream_with_timeout(status, delay, TIMEOUT).await
}

async fn upstream_with_timeout(status: StatusCode, delay: Duration, timeout: Duration) -> (Upstream, Arc<AtomicU32>) {
    let calls = Arc::new(AtomicU32::new(0));
    let counted = calls.clone();
    let library = Router::new().fallback(move || {
        let calls = counted.clone();
        async move {
            calls.fetch_add(1, Ordering::SeqCst);
            tokio::time::sleep(delay).await;
            status
        }
    });
    let resilience = json!({ "upstream_timeout_ms": timeout.as_millis(), "upstream_retries": RETRIES });
    let agent = Router::new().route("/resilience", get(move || async move { Json(resilience) }));
    let http = reqwest::Client::new();
    let settings = Settings::new(http.clone(), Some(spawn(agent).await));
    (Upstream::new(http, settings, spawn(library).await, String::new()), calls)
}

fn result() -> NewResult {
    NewResult {
        game_id: Uuid::new_v4(),
        host_id: "host".into(),
        template_id: None,
        title: "Quiz".into(),
        player_count: 0,
        questions: Vec::new(),
    }
}

#[tokio::test]
async fn gets_stop_retrying_after_the_configured_retries() {
    let (upstream, calls) = upstream(StatusCode::SERVICE_UNAVAILABLE, Duration::ZERO).await;
    assert!(matches!(upstream.quiz("q", "token").await, Err(ApiError::Unavailable(_))));
    assert_eq!(calls.load(Ordering::SeqCst), 1 + RETRIES);
}

#[tokio::test]
async fn the_timeout_covers_the_retries() {
    let timeout = Duration::from_millis(300);
    let (upstream, _) = upstream_with_timeout(StatusCode::SERVICE_UNAVAILABLE, timeout / 2, timeout).await;
    let started = std::time::Instant::now();
    assert!(matches!(upstream.quiz("q", "token").await, Err(ApiError::Unavailable(_))));
    assert!(started.elapsed() < timeout + MARGIN, "took {:?}", started.elapsed());
}

#[tokio::test]
async fn a_missing_resource_is_not_retried() {
    let (upstream, calls) = upstream(StatusCode::NOT_FOUND, Duration::ZERO).await;
    assert!(matches!(upstream.quiz("q", "token").await, Err(ApiError::NotFound("quiz"))));
    assert_eq!(calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn posts_are_sent_once() {
    let (upstream, calls) = upstream(StatusCode::SERVICE_UNAVAILABLE, Duration::ZERO).await;
    assert!(upstream.record_result(&result(), "token").await.is_err());
    assert_eq!(calls.load(Ordering::SeqCst), 1);
}
