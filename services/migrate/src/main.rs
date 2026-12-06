//! One-off job: creates the databases and service users, migrates and seeds. Safe to repeat.

use anyhow::Context;
use aws_config::SdkConfig;
use common::db::iam_connect_options;
use common::quiz::Question;
use common::server::{env, init_logging};
use serde::Deserialize;
use sqlx::migrate::Migrator;
use sqlx::postgres::PgConnectOptions;
use sqlx::types::Json;
use sqlx::{AssertSqlSafe, ConnectOptions, Connection, PgConnection};
use uuid::Uuid;

static LIBRARY: Migrator = sqlx::migrate!("migrations/library");
static HOSTS: Migrator = sqlx::migrate!("migrations/hosts");
const SEED_TEMPLATES: &str = include_str!("../seed/templates.json");
const SEED_AUTHOR: &str = "QuizHub";
const ADMIN_DATABASE: &str = "postgres";

#[derive(Deserialize)]
struct SeedTemplate {
    id: Uuid,
    title: String,
    description: String,
    questions: Vec<Question>,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    init_logging();
    let admin = Admin::from_env().await?;
    for (database, migrator) in [("library", &LIBRARY), ("hosts", &HOSTS)] {
        let mut connection = admin.options(ADMIN_DATABASE).await?.connect().await?;
        create_database(&mut connection, database).await?;
        create_user(&mut connection, database).await?;
        connection.close().await?;

        let mut connection = admin.options(database).await?.connect().await?;
        migrator.run(&mut connection).await?;
        grant_access(&mut connection, database).await?;
        if database == "library" {
            seed(&mut connection).await?;
        }
        connection.close().await?;
        tracing::info!(database, "migrated");
    }
    Ok(())
}

/// Sign-in of the administrator: a URL locally, on AWS a fresh IAM token for every connection.
enum Admin {
    Url(Box<PgConnectOptions>),
    Iam(Box<IamAdmin>),
}

struct IamAdmin {
    aws: SdkConfig,
    host: String,
    user: String,
    ca_file: String,
}

impl Admin {
    async fn from_env() -> anyhow::Result<Self> {
        Ok(match std::env::var("ADMIN_DATABASE_URL") {
            Ok(url) => Self::Url(Box::new(url.parse().context("ADMIN_DATABASE_URL is invalid")?)),
            Err(_) => Self::Iam(Box::new(IamAdmin {
                aws: aws_config::load_from_env().await,
                host: env("DB_HOST")?,
                user: env("DB_ADMIN_USER")?,
                ca_file: env("DB_CA_FILE")?,
            })),
        })
    }

    async fn options(&self, database: &str) -> anyhow::Result<PgConnectOptions> {
        match self {
            Self::Url(options) => Ok((**options).clone().database(database)),
            Self::Iam(iam) => iam_connect_options(&iam.aws, &iam.host, &iam.user, database, &iam.ca_file).await,
        }
    }
}

async fn create_database(connection: &mut PgConnection, name: &str) -> sqlx::Result<()> {
    let exists: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname = $1)")
        .bind(name)
        .fetch_one(&mut *connection)
        .await?;
    if !exists {
        execute(connection, format!("CREATE DATABASE {name}")).await?;
    }
    Ok(())
}

/// Each service signs in as its own user; on RDS with an IAM token instead of a password.
async fn create_user(connection: &mut PgConnection, name: &str) -> sqlx::Result<()> {
    if !role_exists(connection, name).await? {
        execute(connection, format!("CREATE ROLE {name} LOGIN")).await?;
    }
    if role_exists(connection, "rds_iam").await? {
        execute(connection, format!("GRANT rds_iam TO {name}")).await?;
    }
    Ok(())
}

async fn role_exists(connection: &mut PgConnection, name: &str) -> sqlx::Result<bool> {
    sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1)")
        .bind(name)
        .fetch_one(connection)
        .await
}

async fn grant_access(connection: &mut PgConnection, user: &str) -> sqlx::Result<()> {
    for statement in [
        format!("REVOKE CONNECT ON DATABASE {user} FROM PUBLIC"),
        format!("GRANT CONNECT ON DATABASE {user} TO {user}"),
        format!("GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO {user}"),
        format!("REVOKE ALL ON _sqlx_migrations FROM {user}"),
    ] {
        execute(connection, statement).await?;
    }
    Ok(())
}

async fn seed(connection: &mut PgConnection) -> anyhow::Result<()> {
    let templates: Vec<SeedTemplate> = serde_json::from_str(SEED_TEMPLATES)?;
    for template in templates {
        sqlx::query(
            "INSERT INTO templates (id, author_name, title, description, questions, status, published_at)
             VALUES ($1, $2, $3, $4, $5, 'published', now())
             ON CONFLICT (id) DO UPDATE
             SET title = excluded.title, description = excluded.description, questions = excluded.questions",
        )
        .bind(template.id)
        .bind(SEED_AUTHOR)
        .bind(template.title)
        .bind(template.description)
        .bind(Json(template.questions))
        .execute(&mut *connection)
        .await?;
    }
    Ok(())
}

/// Only for statements built from the fixed database names above; these cannot use parameters.
async fn execute(connection: &mut PgConnection, statement: String) -> sqlx::Result<()> {
    sqlx::query(AssertSqlSafe(statement)).execute(connection).await?;
    Ok(())
}
