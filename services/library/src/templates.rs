//! Templates from submission through moderation to the marketplace.
//!
//! Every transition is guarded by the current status, so repeated commands change nothing.

use chrono::{DateTime, Utc};
use common::quiz::Question;
use serde::{Deserialize, Serialize};
use sqlx::types::Json;
use sqlx::{PgPool, Postgres, Transaction};
use uuid::Uuid;

/// Titles at least this similar to a published template of another author count as duplicates.
const DUPLICATE_SIMILARITY: f32 = 0.8;
const PAGE_SIZE: i64 = 50;
/// Leaves time for a workflow start that is still in flight.
const SWEEP_AGE_MINUTES: i32 = 2;
/// How long the workflow may take to carry out a decision before another one is accepted.
const DECISION_MINUTES: i32 = 5;
/// Longer than delivering a decision takes.
const DELIVERY_MINUTES: i32 = 1;
/// Longer than the automated checks take, including all their retries and timeouts.
const ABANDONED_MINUTES: i32 = 60;

const SUBMITTED: &str = "SELECT author_name, title, description, questions, attempt FROM templates
     WHERE id = $1 AND status IN ('pending', 'in_review')";

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct Template {
    pub id: Uuid,
    pub author_name: String,
    pub title: String,
    pub description: String,
    pub questions: Json<Vec<Question>>,
    pub status: String,
    pub reject_reason: Option<String>,
    pub submitted_at: DateTime<Utc>,
    pub published_at: Option<DateTime<Utc>>,
    pub copy_count: i64,
    pub times_played: i64,
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct Listing {
    pub id: Uuid,
    pub author_name: String,
    pub title: String,
    pub description: String,
    pub question_count: i32,
    pub copy_count: i64,
    pub times_played: i64,
    /// Share of correct answers, once the template has been played.
    pub correct_rate: Option<f64>,
    pub average_stars: Option<f64>,
}

#[derive(Debug, Clone)]
pub struct Submission<'a> {
    pub id: Uuid,
    pub host_id: &'a str,
    pub author_name: &'a str,
    pub title: &'a str,
    pub description: &'a str,
    pub questions: &'a [Question],
}

/// Decision of an admin, in the form the workflow expects.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "decision", rename_all = "lowercase")]
pub enum Decision {
    Approve,
    Reject { reason: String },
}

/// Outcome of putting a submission in front of the admins.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Queued {
    Waiting,
    /// An admin decided while no workflow was waiting.
    Decided(Decision),
    /// The submission is missing, published or rejected.
    Refused,
}

/// Undecided submission, as needed to start its workflow.
#[derive(Debug, Clone, sqlx::FromRow)]
pub struct Submitted {
    pub author_name: String,
    pub title: String,
    pub description: String,
    pub questions: Json<Vec<Question>>,
    pub attempt: i32,
}

/// Workflow task that waits for the decision of an admin.
#[derive(Clone, Copy)]
pub struct ReviewTask<'a> {
    pub attempt: i32,
    pub token: &'a str,
}

pub enum Undelivered {
    Locked(Box<Delivery>),
    /// Delivered or carried out already.
    Nothing,
    TakenBack,
}

/// A locked decision. Dropping it leaves the decision undelivered.
pub struct Delivery {
    transaction: Transaction<'static, Postgres>,
    id: Uuid,
    pub decision: Decision,
    pub task_token: Option<String>,
    pub submission: Submitted,
}

impl Delivery {
    /// Records the delivery, and the attempt that was started for it.
    pub async fn finish(mut self, started: Option<i32>) -> sqlx::Result<()> {
        sqlx::query(
            "UPDATE templates SET decision_delivered = true, attempt = coalesce($2, attempt),
                 execution_started_at = CASE WHEN $2::int IS NULL THEN execution_started_at ELSE now() END
             WHERE id = $1",
        )
        .bind(self.id)
        .bind(started)
        .execute(&mut *self.transaction)
        .await?;
        self.transaction.commit().await
    }
}

#[derive(Debug, Clone)]
pub struct Templates(PgPool);

impl Templates {
    pub fn new(pool: PgPool) -> Self {
        Self(pool)
    }

    pub async fn ping(&self) -> sqlx::Result<()> {
        sqlx::query("SELECT 1").execute(&self.0).await?;
        Ok(())
    }

    /// Published templates, best text match first when searching.
    pub async fn browse(&self, search: Option<&str>) -> sqlx::Result<Vec<Listing>> {
        sqlx::query_as(
            "SELECT t.id, t.author_name, t.title, t.description,
                    jsonb_array_length(t.questions) AS question_count, t.copy_count, t.times_played,
                    t.answers_correct::float8 / NULLIF(t.answers_total, 0) AS correct_rate,
                    (SELECT avg(stars)::float8 FROM ratings WHERE template_id = t.id) AS average_stars
             FROM templates t
             WHERE t.status = 'published'
               AND ($1::text IS NULL OR strpos(lower(t.title), lower($1)) > 0 OR t.title % $1)
             ORDER BY similarity(t.title, coalesce($1, '')) DESC, t.copy_count DESC, t.published_at DESC
             LIMIT $2",
        )
        .bind(search)
        .bind(PAGE_SIZE)
        .fetch_all(&self.0)
        .await
    }

    pub async fn published(&self, id: Uuid) -> sqlx::Result<Option<Template>> {
        sqlx::query_as("SELECT * FROM templates WHERE id = $1 AND status = 'published'")
            .bind(id)
            .fetch_optional(&self.0)
            .await
    }

    pub async fn submissions(&self, host_id: &str) -> sqlx::Result<Vec<Template>> {
        sqlx::query_as("SELECT * FROM templates WHERE host_id = $1 ORDER BY submitted_at DESC")
            .bind(host_id)
            .fetch_all(&self.0)
            .await
    }

    /// Submissions that an admin can decide on now, by the same rule as `decide`.
    pub async fn review_queue(&self) -> sqlx::Result<Vec<Template>> {
        sqlx::query_as(
            "SELECT * FROM templates
             WHERE status = 'in_review' AND (decision IS NULL OR decided_at < now() - make_interval(mins => $1))
             ORDER BY submitted_at LIMIT $2",
        )
        .bind(DECISION_MINUTES)
        .bind(PAGE_SIZE)
        .fetch_all(&self.0)
        .await
    }

    /// Stores a submission. Repeating it changes nothing; returns false if it was stored with other content.
    pub async fn submit(&self, submission: &Submission<'_>) -> sqlx::Result<bool> {
        sqlx::query(
            "INSERT INTO templates (id, host_id, author_name, title, description, questions)
             VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (id) DO NOTHING",
        )
        .bind(submission.id)
        .bind(submission.host_id)
        .bind(submission.author_name)
        .bind(submission.title)
        .bind(submission.description)
        .bind(Json(submission.questions))
        .execute(&self.0)
        .await?;
        sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM templates
             WHERE id = $1 AND host_id = $2 AND title = $3 AND description = $4 AND questions = $5)",
        )
        .bind(submission.id)
        .bind(submission.host_id)
        .bind(submission.title)
        .bind(submission.description)
        .bind(Json(submission.questions))
        .fetch_one(&self.0)
        .await
    }

    /// Rates a published template; returns false if there is no such template.
    pub async fn rate(&self, id: Uuid, host_id: &str, stars: i16) -> sqlx::Result<bool> {
        let query = sqlx::query(
            "INSERT INTO ratings (template_id, host_id, stars)
             SELECT id, $2, $3 FROM templates WHERE id = $1 AND status = 'published'
             ON CONFLICT (template_id, host_id) DO UPDATE SET stars = excluded.stars",
        );
        Ok(query.bind(id).bind(host_id).bind(stars).execute(&self.0).await?.rows_affected() == 1)
    }

    /// Published template of another author whose title is nearly the same as that of a submission. Authors may
    /// publish a new version of their own.
    pub async fn duplicate_of(&self, id: Uuid) -> sqlx::Result<Option<Uuid>> {
        sqlx::query_scalar(
            "SELECT other.id FROM templates mine
             JOIN templates other ON other.status = 'published' AND other.host_id IS DISTINCT FROM mine.host_id
             WHERE mine.id = $1 AND similarity(mine.title, other.title) >= $2
             ORDER BY similarity(mine.title, other.title) DESC LIMIT 1",
        )
        .bind(id)
        .bind(DUPLICATE_SIMILARITY)
        .fetch_optional(&self.0)
        .await
    }

    pub async fn submitted(&self, id: Uuid) -> sqlx::Result<Option<Submitted>> {
        sqlx::query_as(SUBMITTED).bind(id).fetch_optional(&self.0).await
    }

    /// Puts a submission in front of the admins, on behalf of a workflow or without one. A repeated command
    /// replaces the task token; one of an older attempt is refused.
    pub async fn queue_for_review(&self, id: Uuid, task: Option<ReviewTask<'_>>) -> sqlx::Result<Queued> {
        // The caller answers the task with a decision that is already there, so nobody else may send it.
        let decision: Option<Option<Json<Decision>>> = sqlx::query_scalar(
            "UPDATE templates SET status = 'in_review', task_token = $2, attempt = coalesce($3, attempt),
                 decision_delivered = decision IS NOT NULL
             WHERE id = $1 AND status IN ('pending', 'in_review') AND ($3 IS NULL OR attempt <= $3)
             RETURNING decision",
        )
        .bind(id)
        .bind(task.map(|task| task.token))
        .bind(task.map(|task| task.attempt))
        .fetch_optional(&self.0)
        .await?;
        Ok(match decision {
            None => Queued::Refused,
            Some(None) => Queued::Waiting,
            Some(Some(Json(decision))) => Queued::Decided(decision),
        })
    }

    /// Stores a decision and returns when it was made; `None` means that there is nothing to decide. The first
    /// decision wins, but may be replaced if the workflow does not carry it out in time. Repeating it is fine.
    pub async fn decide(&self, id: Uuid, decision: &Decision) -> sqlx::Result<Option<DateTime<Utc>>> {
        sqlx::query_scalar(
            "UPDATE templates SET decision = $2,
                 decided_at = CASE WHEN decided_at >= now() - make_interval(mins => $3) THEN decided_at ELSE now() END,
                 decision_delivered = decision_delivered AND decided_at >= now() - make_interval(mins => $3)
             WHERE id = $1 AND status = 'in_review'
               AND (decision IS NULL OR decision = $2 OR decided_at < now() - make_interval(mins => $3))
             RETURNING decided_at",
        )
        .bind(id)
        .bind(Json(decision))
        .bind(DECISION_MINUTES)
        .fetch_optional(&self.0)
        .await
    }

    /// True if exactly this decision has been carried out.
    pub async fn carried_out(&self, id: Uuid, decision: &Decision) -> sqlx::Result<bool> {
        let status = match decision {
            Decision::Approve => "published",
            Decision::Reject { .. } => "rejected",
        };
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM templates WHERE id = $1 AND decision = $2 AND status = $3)")
            .bind(id)
            .bind(Json(decision))
            .bind(status)
            .fetch_one(&self.0)
            .await
    }

    /// Takes back a decision that could not be delivered.
    pub async fn undo_decision(&self, id: Uuid, decision: &Decision, decided_at: DateTime<Utc>) -> sqlx::Result<bool> {
        let query = sqlx::query(
            "UPDATE templates SET decision = NULL, decided_at = NULL
             WHERE id = $1 AND status = 'in_review'
               AND decision = $2 AND decided_at = $3 AND NOT decision_delivered",
        );
        let query = query.bind(id).bind(Json(decision)).bind(decided_at);
        Ok(query.execute(&self.0).await?.rows_affected() == 1)
    }

    /// Locks a decision that has not been delivered yet, so that it is sent by one caller at a time.
    pub async fn lock_decision(&self, id: Uuid) -> sqlx::Result<Undelivered> {
        let mut transaction = self.0.begin().await?;
        let row: Option<(Option<Json<Decision>>, bool, Option<String>)> = sqlx::query_as(
            "SELECT decision, decision_delivered, task_token FROM templates
             WHERE id = $1 AND status = 'in_review' FOR UPDATE",
        )
        .bind(id)
        .fetch_optional(&mut *transaction)
        .await?;
        let (decision, task_token) = match row {
            None | Some((Some(_), true, _)) => return Ok(Undelivered::Nothing),
            Some((None, ..)) => return Ok(Undelivered::TakenBack),
            Some((Some(Json(decision)), false, task_token)) => (decision, task_token),
        };
        let submission = sqlx::query_as(SUBMITTED).bind(id).fetch_one(&mut *transaction).await?;
        Ok(Undelivered::Locked(Box::new(Delivery { transaction, id, decision, task_token, submission })))
    }

    /// Decisions that nobody is delivering any more.
    pub async fn undelivered(&self) -> sqlx::Result<Vec<Uuid>> {
        sqlx::query_scalar(
            "SELECT id FROM templates
             WHERE status = 'in_review' AND decision IS NOT NULL AND NOT decision_delivered
               AND decided_at < now() - make_interval(mins => $1)",
        )
        .bind(DELIVERY_MINUTES)
        .fetch_all(&self.0)
        .await
    }

    /// Task token of a submission in review; the outer `None` means it is not in review.
    pub async fn review_token(&self, id: Uuid) -> sqlx::Result<Option<Option<String>>> {
        sqlx::query_scalar("SELECT task_token FROM templates WHERE id = $1 AND status = 'in_review'")
            .bind(id)
            .fetch_optional(&self.0)
            .await
    }

    pub async fn is_published(&self, id: Uuid) -> sqlx::Result<bool> {
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM templates WHERE id = $1 AND status = 'published')")
            .bind(id)
            .fetch_one(&self.0)
            .await
    }

    /// Returns true if this call rejected the submission; published templates stay published.
    pub async fn reject(&self, id: Uuid, reason: &str) -> sqlx::Result<bool> {
        let query = sqlx::query(
            "UPDATE templates SET status = 'rejected', reject_reason = $2, task_token = NULL
             WHERE id = $1 AND status IN ('pending', 'in_review')",
        );
        Ok(query.bind(id).bind(reason).execute(&self.0).await?.rows_affected() == 1)
    }

    /// Publishes a reviewed submission. True also when it already was published.
    pub async fn mark_published(&self, id: Uuid) -> sqlx::Result<bool> {
        let query = sqlx::query(
            "UPDATE templates
             SET status = 'published', published_at = coalesce(published_at, now()), task_token = NULL
             WHERE id = $1 AND status IN ('in_review', 'published')",
        );
        Ok(query.bind(id).execute(&self.0).await?.rows_affected() == 1)
    }

    /// Keeps an unreviewed submission in the queue after its workflow has ended, unless a newer one runs.
    pub async fn return_to_queue(&self, id: Uuid, attempt: i32) -> sqlx::Result<bool> {
        let query = sqlx::query(
            "UPDATE templates SET status = 'in_review', task_token = NULL, attempt = $2,
                 decision = NULL, decided_at = NULL, decision_delivered = false
             WHERE id = $1 AND status IN ('pending', 'in_review') AND attempt <= $2",
        );
        Ok(query.bind(id).bind(attempt).execute(&self.0).await?.rows_affected() == 1)
    }

    /// Records a started workflow. Attempts are numbered from 1 and name the execution, so starting the
    /// same attempt twice runs it once.
    pub async fn mark_started(&self, id: Uuid, attempt: i32) -> sqlx::Result<bool> {
        let query = sqlx::query(
            "UPDATE templates SET attempt = $2, execution_started_at = now()
             WHERE id = $1 AND attempt < $2 AND status IN ('pending', 'in_review')",
        );
        Ok(query.bind(id).bind(attempt).execute(&self.0).await?.rows_affected() == 1)
    }

    /// Puts submissions whose workflow has died during the automated checks in front of the admins.
    pub async fn queue_abandoned(&self) -> sqlx::Result<u64> {
        let query = sqlx::query(
            "UPDATE templates SET status = 'in_review'
             WHERE status = 'pending' AND execution_started_at < now() - make_interval(mins => $1)",
        );
        Ok(query.bind(ABANDONED_MINUTES).execute(&self.0).await?.rows_affected())
    }

    /// Submissions whose workflow was never started.
    pub async fn unstarted(&self) -> sqlx::Result<Vec<Uuid>> {
        sqlx::query_scalar(
            "SELECT id FROM templates
             WHERE status = 'pending' AND execution_started_at IS NULL
               AND submitted_at < now() - make_interval(mins => $1)",
        )
        .bind(SWEEP_AGE_MINUTES)
        .fetch_all(&self.0)
        .await
    }
}
