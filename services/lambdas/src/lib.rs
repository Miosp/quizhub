//! Functions triggered by Step Functions, EventBridge and AWS Backup. Every handler may be repeated.

pub mod activity;
pub mod aurora;
pub mod game;
pub mod image;
pub mod media;
pub mod moderation;
pub mod restore;

use std::fmt;

use ::game::store::Store;
use aws_config::SdkConfig;
use common::server::{env, init_logging};
use lambda_runtime::{Diagnostic, LambdaEvent, service_fn};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

const NOT_READY: &str = "NotReady";
const HANDLER_ERROR: &str = "HandlerError";

/// Event delivered by EventBridge.
#[derive(Debug, Clone, Deserialize)]
pub struct Event<T> {
    pub detail: T,
}

/// A resource is still being produced; the workflow retries on this error type.
#[derive(Debug)]
pub struct NotReady(pub String);

impl fmt::Display for NotReady {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{} does not exist yet", self.0)
    }
}

impl std::error::Error for NotReady {}

/// Serves invocations of one function.
pub async fn run<I, O>(handler: impl AsyncFn(I) -> anyhow::Result<O>) -> Result<(), lambda_runtime::Error>
where
    I: DeserializeOwned,
    O: Serialize,
{
    lambda_runtime::run(service_fn(async |event: LambdaEvent<I>| handler(event.payload).await.map_err(diagnostic)))
        .await
}

/// Logging and AWS configuration, at the start of every function.
pub async fn init() -> SdkConfig {
    init_logging();
    aws_config::load_from_env().await
}

pub fn game_store(aws: &SdkConfig) -> anyhow::Result<Store> {
    Ok(Store::new(aws_sdk_dynamodb::Client::new(aws), env("GAME_TABLE")?))
}

pub fn diagnostic(error: anyhow::Error) -> Diagnostic {
    let error_message = format!("{error:#}");
    tracing::error!(error = error_message, "function failed");
    let error_type = if error.is::<NotReady>() { NOT_READY } else { HANDLER_ERROR };
    Diagnostic { error_type: error_type.into(), error_message }
}
