//! PostgreSQL connections. On AWS the password is a short-lived IAM token.

use std::time::Duration;

use anyhow::Context;
use aws_config::SdkConfig;
use aws_sdk_rds::auth_token::{AuthTokenGenerator, Config};
use sqlx::PgPool;
use sqlx::postgres::{PgConnectOptions, PgPoolOptions, PgSslMode};

use crate::server::env;

const MAX_CONNECTIONS: u32 = 10;
/// A paused Aurora cluster needs up to about 30 seconds to resume.
const ACQUIRE_TIMEOUT: Duration = Duration::from_secs(40);
/// Idle connections are closed so that Aurora can pause.
const IDLE_TIMEOUT: Duration = Duration::from_secs(60);
const TOKEN_LIFETIME_SECONDS: u64 = 15 * 60;
const TOKEN_REFRESH_INTERVAL: Duration = Duration::from_secs(10 * 60);
const TOKEN_RETRY_INTERVAL: Duration = Duration::from_secs(30);
const DEFAULT_PORT: u16 = 5432;

/// Connects with `DATABASE_URL`, or with IAM authentication to `DB_HOST`.
pub async fn connect(aws: &SdkConfig) -> anyhow::Result<PgPool> {
    if let Ok(url) = std::env::var("DATABASE_URL") {
        return Ok(pool_options().connect_lazy(&url)?);
    }
    let iam = IamAuth {
        host: env("DB_HOST")?,
        user: env("DB_USER")?,
        database: env("DB_NAME")?,
        ca_file: env("DB_CA_FILE")?,
        aws: aws.clone(),
    };
    let pool = pool_options().connect_lazy_with(iam.connect_options().await?);
    tokio::spawn(refresh_tokens(pool.clone(), iam));
    Ok(pool)
}

fn pool_options() -> PgPoolOptions {
    PgPoolOptions::new()
        .min_connections(0)
        .max_connections(MAX_CONNECTIONS)
        .acquire_timeout(ACQUIRE_TIMEOUT)
        .idle_timeout(IDLE_TIMEOUT)
}

struct IamAuth {
    host: String,
    user: String,
    database: String,
    /// CA bundle that signs the database certificate.
    ca_file: String,
    aws: SdkConfig,
}

impl IamAuth {
    async fn connect_options(&self) -> anyhow::Result<PgConnectOptions> {
        let config = Config::builder()
            .hostname(&self.host)
            .port(u64::from(DEFAULT_PORT))
            .username(&self.user)
            .expires_in(TOKEN_LIFETIME_SECONDS)
            .build()
            .map_err(|error| anyhow::anyhow!("invalid token settings: {error}"))?;
        let token = AuthTokenGenerator::new(config)
            .auth_token(&self.aws)
            .await
            .map_err(|error| anyhow::anyhow!(error))
            .context("generating a database token")?;
        Ok(PgConnectOptions::new_without_pgpass()
            .host(&self.host)
            .port(DEFAULT_PORT)
            .username(&self.user)
            .database(&self.database)
            .password(token.as_str())
            .ssl_mode(PgSslMode::VerifyFull)
            .ssl_root_cert(&self.ca_file))
    }
}

async fn refresh_tokens(pool: PgPool, iam: IamAuth) {
    let mut wait = TOKEN_REFRESH_INTERVAL;
    while !pool.is_closed() {
        tokio::time::sleep(wait).await;
        wait = match iam.connect_options().await {
            Ok(options) => {
                pool.set_connect_options(options);
                TOKEN_REFRESH_INTERVAL
            }
            Err(error) => {
                tracing::error!(error = format!("{error:#}"), "database token refresh failed");
                TOKEN_RETRY_INTERVAL
            }
        };
    }
}
