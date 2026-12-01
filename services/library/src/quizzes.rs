use chrono::{DateTime, Utc};
use common::quiz::Question;
use serde::Serialize;
use sqlx::types::Json;
use sqlx::{PgPool, Postgres, Transaction};
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct Quiz {
    pub id: Uuid,
    pub host_id: String,
    pub title: String,
    pub questions: Json<Vec<Question>>,
    pub source_template_id: Option<Uuid>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct QuizSummary {
    pub id: Uuid,
    pub title: String,
    pub question_count: i32,
    pub source_template_id: Option<Uuid>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug)]
pub enum AddOutcome {
    Added(Quiz),
    LimitReached,
    /// The template to copy is not published.
    NoTemplate,
}

#[derive(Debug, Clone)]
pub struct Quizzes(PgPool);

impl Quizzes {
    pub fn new(pool: PgPool) -> Self {
        Self(pool)
    }

    pub async fn list(&self, host_id: &str) -> sqlx::Result<Vec<QuizSummary>> {
        sqlx::query_as(
            "SELECT id, title, jsonb_array_length(questions) AS question_count, source_template_id, updated_at
             FROM quizzes WHERE host_id = $1 ORDER BY updated_at DESC",
        )
        .bind(host_id)
        .fetch_all(&self.0)
        .await
    }

    pub async fn get(&self, id: Uuid, host_id: &str) -> sqlx::Result<Option<Quiz>> {
        sqlx::query_as("SELECT * FROM quizzes WHERE id = $1 AND host_id = $2")
            .bind(id)
            .bind(host_id)
            .fetch_optional(&self.0)
            .await
    }

    pub async fn create(
        &self,
        host_id: &str,
        title: &str,
        questions: &[Question],
        max_quizzes: u32,
    ) -> sqlx::Result<AddOutcome> {
        let Some(mut transaction) = self.begin_within_limit(host_id, max_quizzes).await? else {
            return Ok(AddOutcome::LimitReached);
        };
        let quiz =
            sqlx::query_as("INSERT INTO quizzes (id, host_id, title, questions) VALUES ($1, $2, $3, $4) RETURNING *")
                .bind(Uuid::new_v4())
                .bind(host_id)
                .bind(title)
                .bind(Json(questions))
                .fetch_one(&mut *transaction)
                .await?;
        transaction.commit().await?;
        Ok(AddOutcome::Added(quiz))
    }

    /// Copies a published template into a host's library and counts the copy.
    pub async fn copy_template(&self, host_id: &str, template_id: Uuid, max_quizzes: u32) -> sqlx::Result<AddOutcome> {
        let Some(mut transaction) = self.begin_within_limit(host_id, max_quizzes).await? else {
            return Ok(AddOutcome::LimitReached);
        };
        let quiz = sqlx::query_as(
            "WITH template AS (
                 UPDATE templates SET copy_count = copy_count + 1
                 WHERE id = $3 AND status = 'published'
                 RETURNING id, title, questions)
             INSERT INTO quizzes (id, host_id, title, questions, source_template_id)
             SELECT $1, $2, title, questions, id FROM template
             RETURNING *",
        )
        .bind(Uuid::new_v4())
        .bind(host_id)
        .bind(template_id)
        .fetch_optional(&mut *transaction)
        .await?;
        transaction.commit().await?;
        Ok(quiz.map_or(AddOutcome::NoTemplate, AddOutcome::Added))
    }

    pub async fn update(
        &self,
        id: Uuid,
        host_id: &str,
        title: &str,
        questions: &[Question],
    ) -> sqlx::Result<Option<Quiz>> {
        sqlx::query_as(
            "UPDATE quizzes SET title = $3, questions = $4, updated_at = now()
             WHERE id = $1 AND host_id = $2 RETURNING *",
        )
        .bind(id)
        .bind(host_id)
        .bind(title)
        .bind(Json(questions))
        .fetch_optional(&self.0)
        .await
    }

    pub async fn delete(&self, id: Uuid, host_id: &str) -> sqlx::Result<bool> {
        let query = sqlx::query("DELETE FROM quizzes WHERE id = $1 AND host_id = $2").bind(id).bind(host_id);
        Ok(query.execute(&self.0).await?.rows_affected() == 1)
    }

    /// Starts a transaction that may add one quiz; `None` if the host has reached the limit.
    /// The lock makes concurrent additions of one host wait for each other.
    async fn begin_within_limit(
        &self,
        host_id: &str,
        max_quizzes: u32,
    ) -> sqlx::Result<Option<Transaction<'static, Postgres>>> {
        let mut transaction = self.0.begin().await?;
        sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
            .bind(host_id)
            .execute(&mut *transaction)
            .await?;
        let count: i64 = sqlx::query_scalar("SELECT count(*) FROM quizzes WHERE host_id = $1")
            .bind(host_id)
            .fetch_one(&mut *transaction)
            .await?;
        Ok((count < i64::from(max_quizzes)).then_some(transaction))
    }
}
