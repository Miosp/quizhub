use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sqlx::PgPool;
use sqlx::types::Json;
use uuid::Uuid;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionResult {
    pub text: String,
    pub answers: i64,
    pub correct: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewResult {
    pub game_id: Uuid,
    pub host_id: String,
    pub template_id: Option<Uuid>,
    pub title: String,
    pub player_count: i32,
    pub questions: Vec<QuestionResult>,
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct GameResult {
    pub game_id: Uuid,
    pub title: String,
    pub player_count: i32,
    pub questions: Json<Vec<QuestionResult>>,
    pub finished_at: DateTime<Utc>,
}

#[derive(Debug, Clone)]
pub struct Results(PgPool);

impl Results {
    pub fn new(pool: PgPool) -> Self {
        Self(pool)
    }

    /// Stores a finished game and updates the statistics of its template, once per game.
    pub async fn record(&self, result: &NewResult) -> sqlx::Result<bool> {
        let mut transaction = self.0.begin().await?;
        let inserted = sqlx::query(
            "INSERT INTO game_results (game_id, host_id, template_id, title, player_count, questions)
             VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (game_id) DO NOTHING",
        )
        .bind(result.game_id)
        .bind(&result.host_id)
        .bind(result.template_id)
        .bind(&result.title)
        .bind(result.player_count)
        .bind(Json(&result.questions))
        .execute(&mut *transaction)
        .await?
        .rows_affected()
            == 1;
        if let (true, Some(template_id)) = (inserted, result.template_id) {
            let total = |value: fn(&QuestionResult) -> i64| result.questions.iter().map(value).sum::<i64>();
            sqlx::query(
                "UPDATE templates SET times_played = times_played + 1,
                     answers_total = answers_total + $2, answers_correct = answers_correct + $3
                 WHERE id = $1",
            )
            .bind(template_id)
            .bind(total(|question| question.answers))
            .bind(total(|question| question.correct))
            .execute(&mut *transaction)
            .await?;
        }
        transaction.commit().await?;
        Ok(inserted)
    }

    pub async fn list(&self, host_id: &str) -> sqlx::Result<Vec<GameResult>> {
        sqlx::query_as(
            "SELECT game_id, title, player_count, questions, finished_at
             FROM game_results WHERE host_id = $1 ORDER BY finished_at DESC LIMIT 100",
        )
        .bind(host_id)
        .fetch_all(&self.0)
        .await
    }
}
