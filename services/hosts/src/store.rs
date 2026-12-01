use chrono::{DateTime, Utc};
use serde::Serialize;
use sqlx::PgPool;
use uuid::Uuid;

const DEFAULT_DISPLAY_NAME: &str = "Host";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct Profile {
    pub id: String,
    pub display_name: String,
    pub plan: String,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone)]
pub struct Store(PgPool);

impl Store {
    pub fn new(pool: PgPool) -> Self {
        Self(pool)
    }

    pub async fn ping(&self) -> sqlx::Result<()> {
        sqlx::query("SELECT 1").execute(&self.0).await?;
        Ok(())
    }

    /// Profile of a host, created on first use.
    pub async fn profile(&self, id: &str) -> sqlx::Result<Profile> {
        sqlx::query("INSERT INTO hosts (id, display_name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING")
            .bind(id)
            .bind(DEFAULT_DISPLAY_NAME)
            .execute(&self.0)
            .await?;
        sqlx::query_as("SELECT id, display_name, plan, created_at FROM hosts WHERE id = $1")
            .bind(id)
            .fetch_one(&self.0)
            .await
    }

    pub async fn rename(&self, id: &str, display_name: &str) -> sqlx::Result<()> {
        sqlx::query("UPDATE hosts SET display_name = $2 WHERE id = $1")
            .bind(id)
            .bind(display_name)
            .execute(&self.0)
            .await?;
        Ok(())
    }

    /// Returns false if the host does not exist.
    pub async fn set_plan(&self, id: &str, plan: &str) -> sqlx::Result<bool> {
        let result =
            sqlx::query("UPDATE hosts SET plan = $2 WHERE id = $1").bind(id).bind(plan).execute(&self.0).await?;
        Ok(result.rows_affected() == 1)
    }

    /// Counts a submission against the monthly quota. Repeating the same submission is free.
    /// Returns false if the quota is used up.
    pub async fn use_publish_quota(&self, host_id: &str, submission_id: Uuid, quota: u32) -> sqlx::Result<bool> {
        let mut transaction = self.0.begin().await?;
        // The row lock makes concurrent submissions of one host wait for each other.
        sqlx::query("SELECT 1 FROM hosts WHERE id = $1 FOR UPDATE").bind(host_id).execute(&mut *transaction).await?;
        let allowed: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM publish_usage WHERE submission_id = $2 AND host_id = $1)
                 OR (SELECT count(*) FROM publish_usage
                     WHERE host_id = $1 AND created_at >= date_trunc('month', now())) < $3",
        )
        .bind(host_id)
        .bind(submission_id)
        .bind(i64::from(quota))
        .fetch_one(&mut *transaction)
        .await?;
        if allowed {
            sqlx::query("INSERT INTO publish_usage (submission_id, host_id) VALUES ($1, $2) ON CONFLICT DO NOTHING")
                .bind(submission_id)
                .bind(host_id)
                .execute(&mut *transaction)
                .await?;
        }
        transaction.commit().await?;
        Ok(allowed)
    }
}
