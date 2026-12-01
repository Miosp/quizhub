//! HTTP server setup: logging, health endpoints, AZ headers and draining on SIGTERM.

use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use anyhow::Context;
use axum::Router;
use axum::http::{HeaderName, HeaderValue, StatusCode};
use axum::routing::get;
use tokio::net::TcpListener;
use tokio::signal::unix::{SignalKind, signal};
use tower_http::set_header::SetResponseHeaderLayer;
use tower_http::trace::TraceLayer;
use tracing_subscriber::EnvFilter;

use crate::task::TaskIdentity;

const DEFAULT_PORT: u16 = 8080;
/// How long the service keeps serving after SIGTERM while load balancers notice the failing health check.
const DRAIN_TIME: Duration = Duration::from_secs(25);

pub fn init_logging() {
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    tracing_subscriber::fmt().json().with_env_filter(filter).init();
}

/// Required environment variable.
pub fn env(name: &str) -> anyhow::Result<String> {
    std::env::var(name).with_context(|| format!("environment variable {name} is not set"))
}

/// Adds `/health` (process only) and the `x-az` / `x-task` response headers.
pub fn with_defaults(router: Router, identity: &TaskIdentity, draining: Arc<AtomicBool>) -> anyhow::Result<Router> {
    let health = move || async move {
        if draining.load(Ordering::Relaxed) { StatusCode::SERVICE_UNAVAILABLE } else { StatusCode::OK }
    };
    Ok(router
        .route("/health", get(health))
        .layer(header_layer("x-az", &identity.zone)?)
        .layer(header_layer("x-task", &identity.task)?)
        .layer(TraceLayer::new_for_http()))
}

fn header_layer(name: &'static str, value: &str) -> anyhow::Result<SetResponseHeaderLayer<HeaderValue>> {
    Ok(SetResponseHeaderLayer::overriding(HeaderName::from_static(name), HeaderValue::from_str(value)?))
}

/// Serves until SIGTERM or Ctrl-C.
pub async fn serve(router: Router, identity: &TaskIdentity) -> anyhow::Result<()> {
    let port = match std::env::var("PORT") {
        Ok(port) => port.parse().context("PORT is not a number")?,
        Err(_) => DEFAULT_PORT,
    };
    let draining = Arc::new(AtomicBool::new(false));
    let app = with_defaults(router, identity, draining.clone())?;
    let listener = TcpListener::bind(SocketAddr::from(([0, 0, 0, 0], port))).await?;
    tracing::info!(port, zone = identity.zone, "listening");
    axum::serve(listener, app).with_graceful_shutdown(shutdown(draining)).await?;
    Ok(())
}

async fn shutdown(draining: Arc<AtomicBool>) {
    if stop_signal().await == Stop::Terminate {
        draining.store(true, Ordering::Relaxed);
        tracing::info!("draining");
        tokio::time::sleep(DRAIN_TIME).await;
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stop {
    Terminate,
    Interrupt,
}

/// Waits for SIGTERM or Ctrl-C. May be used by several tasks at once.
pub async fn stop_signal() -> Stop {
    let mut terminate = signal(SignalKind::terminate()).expect("SIGTERM handler can be installed");
    tokio::select! {
        _ = terminate.recv() => Stop::Terminate,
        _ = tokio::signal::ctrl_c() => Stop::Interrupt,
    }
}
