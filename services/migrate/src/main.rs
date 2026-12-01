//! One-off job: creates the databases and service users, migrates and seeds. Safe to repeat.

use anyhow::{Context, anyhow};
use common::quiz::Question;
use common::server::{env, init_logging};
use serde::Deserialize;
use sqlx::migrate::Migrator;
use sqlx::postgres::{PgConnectOptions, PgSslMode};
use sqlx::types::Json;
use sqlx::{AssertSqlSafe, ConnectOptions, Connection, PgConnection};
use uuid::Uuid;

static LIBRARY: Migrator = sqlx::migrate!("migrations/library");
static HOSTS: Migrator = sqlx::migrate!("migrations/hosts");
const SEED_TEMPLATES: &str = include_str!("../seed/templates.json");
const SEED_AUTHOR: &str = "QuizHub";
const ADMIN_DATABASE: &str = "postgres";
const DEFAULT_PORT: u16 = 5432;

#[derive(Deserialize)]
struct SeedTemplate {
    id: Uuid,
    title: String,
    description: String,
    questions: Vec<Question>,
}

#[derive(Deserialize)]
struct AdminSecret {
    username: String,
    password: String,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    init_logging();
    let admin = match std::env::var("ADMIN_DATABASE_URL") {
        Ok(url) => url.parse().context("ADMIN_DATABASE_URL is invalid")?,
        Err(_) => with_secret(&env("DB_HOST")?, &env("DB_ADMIN_SECRET")?, &env("DB_CA_FILE")?)?,
    };
    for (database, migrator) in [("library", &LIBRARY), ("hosts", &HOSTS)] {
        let mut connection = admin.connect().await?;
        create_database(&mut connection, database).await?;
        create_user(&mut connection, database).await?;
        connection.close().await?;

        let mut connection = admin.clone().database(database).connect().await?;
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

/// Connection with the JSON of a Secrets Manager database secret.
fn with_secret(host: &str, secret: &str, ca_file: &str) -> anyhow::Result<PgConnectOptions> {
    // The parser error is dropped, because it may quote the secret.
    let secret: AdminSecret =
        serde_json::from_str(secret).map_err(|_| anyhow!("DB_ADMIN_SECRET needs a username and a password"))?;
    Ok(PgConnectOptions::new_without_pgpass()
        .host(host)
        .port(DEFAULT_PORT)
        .username(&secret.username)
        .password(&secret.password)
        .database(ADMIN_DATABASE)
        .ssl_mode(PgSslMode::VerifyFull)
        .ssl_root_cert(ca_file))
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_secret_is_used_with_a_verified_connection() {
        let secret = r#"{"username":"admin","password":"p@ss/word","engine":"postgres"}"#;
        let options = with_secret("db.example", secret, "/ca.pem").unwrap();
        assert_eq!((options.get_host(), options.get_username()), ("db.example", "admin"));
        assert_eq!(options.get_database(), Some(ADMIN_DATABASE));
        assert!(matches!(options.get_ssl_mode(), PgSslMode::VerifyFull));
    }

    #[test]
    fn a_broken_secret_is_not_quoted_in_the_error() {
        let Err(error) = with_secret("db.example", r#"{"username":"admin","password":4242}"#, "/ca.pem") else {
            panic!("accepted");
        };
        assert!(!format!("{error:#}").contains("4242"));
    }
}
