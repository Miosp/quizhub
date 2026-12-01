use axum::extract::{FromRef, Path, Query, State};
use axum::http::StatusCode;
use axum::routing::{get, post, put};
use axum::{Json, Router};
use common::auth::{Admin, Host, TokenVerifier};
use common::error::{ApiError, ApiResult};
use common::quiz::{self, Question, has_length};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::quizzes::{AddOutcome, Quiz, QuizSummary, Quizzes};
use crate::results::{GameResult, Results};
use crate::templates::{Listing, Submission, Template, Templates};
use crate::upstream::Hosts;

const MAX_TITLE_LENGTH: usize = 100;
const MAX_DESCRIPTION_LENGTH: usize = 500;
const MAX_REASON_LENGTH: usize = 500;
const STARS: std::ops::RangeInclusive<i16> = 1..=5;

#[derive(Debug, Clone, FromRef)]
pub struct AppState {
    pub quizzes: Quizzes,
    pub templates: Templates,
    pub results: Results,
    pub hosts: Hosts,
    pub verifier: TokenVerifier,
}

pub fn router(state: AppState) -> Router {
    Router::new()
        .route("/ready", get(ready))
        .route("/quizzes", get(list_quizzes).post(create_quiz))
        .route("/quizzes/{id}", get(get_quiz).put(update_quiz).delete(delete_quiz))
        .route("/quizzes/{id}/publish", post(publish))
        .route("/submissions", get(list_submissions))
        .route("/templates", get(browse))
        .route("/templates/{id}", get(get_template))
        .route("/templates/{id}/copy", post(copy_template))
        .route("/templates/{id}/rating", put(rate))
        .route("/moderation", get(review_queue))
        .route("/moderation/{id}", post(review))
        .route("/results", get(list_results))
        .with_state(state)
}

#[derive(Deserialize)]
struct QuizBody {
    title: String,
    questions: Vec<Question>,
}

impl QuizBody {
    fn validate(&self) -> ApiResult<()> {
        if !has_length(&self.title, MAX_TITLE_LENGTH) {
            return Err(ApiError::bad_request(format!("title must have 1 to {MAX_TITLE_LENGTH} characters")));
        }
        quiz::validate(&self.questions)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Publish {
    /// Chosen by the client, so that a retry does not use up the publish quota again.
    submission_id: Uuid,
    description: String,
}

#[derive(Serialize)]
struct Submitted {
    id: Uuid,
}

#[derive(Deserialize)]
struct Search {
    q: Option<String>,
}

#[derive(Deserialize)]
struct Rating {
    stars: i16,
}

#[derive(Deserialize)]
#[serde(tag = "decision", rename_all = "lowercase")]
enum Review {
    Approve,
    Reject { reason: String },
}

/// Public view of a template. Without the answers, since players could look them up during a game.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Preview {
    id: Uuid,
    author_name: String,
    title: String,
    description: String,
    questions: Vec<PreviewQuestion>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PreviewQuestion {
    text: String,
    image_key: Option<String>,
    options: Vec<String>,
}

impl From<Template> for Preview {
    fn from(template: Template) -> Self {
        let question = |question: Question| PreviewQuestion {
            text: question.text,
            image_key: question.image_key,
            options: question.options,
        };
        Self {
            id: template.id,
            author_name: template.author_name,
            title: template.title,
            description: template.description,
            questions: template.questions.0.into_iter().map(question).collect(),
        }
    }
}

async fn ready(State(templates): State<Templates>) -> ApiResult<StatusCode> {
    templates.ping().await.map_err(|error| ApiError::Unavailable(error.into()))?;
    Ok(StatusCode::OK)
}

async fn list_quizzes(State(quizzes): State<Quizzes>, host: Host) -> ApiResult<Json<Vec<QuizSummary>>> {
    Ok(Json(quizzes.list(&host.id).await?))
}

async fn create_quiz(
    State(state): State<AppState>,
    host: Host,
    Json(body): Json<QuizBody>,
) -> ApiResult<(StatusCode, Json<Quiz>)> {
    body.validate()?;
    let max_quizzes = state.hosts.limits(&host.token).await?.max_quizzes;
    added(state.quizzes.create(&host.id, body.title.trim(), &body.questions, max_quizzes).await?)
}

async fn get_quiz(State(quizzes): State<Quizzes>, host: Host, Path(id): Path<Uuid>) -> ApiResult<Json<Quiz>> {
    quizzes.get(id, &host.id).await?.map(Json).ok_or(ApiError::NotFound("quiz"))
}

async fn update_quiz(
    State(quizzes): State<Quizzes>,
    host: Host,
    Path(id): Path<Uuid>,
    Json(body): Json<QuizBody>,
) -> ApiResult<Json<Quiz>> {
    body.validate()?;
    let quiz = quizzes.update(id, &host.id, body.title.trim(), &body.questions).await?;
    quiz.map(Json).ok_or(ApiError::NotFound("quiz"))
}

async fn delete_quiz(State(quizzes): State<Quizzes>, host: Host, Path(id): Path<Uuid>) -> ApiResult<StatusCode> {
    if !quizzes.delete(id, &host.id).await? {
        return Err(ApiError::NotFound("quiz"));
    }
    Ok(StatusCode::NO_CONTENT)
}

async fn publish(
    State(state): State<AppState>,
    host: Host,
    Path(id): Path<Uuid>,
    Json(body): Json<Publish>,
) -> ApiResult<(StatusCode, Json<Submitted>)> {
    if !has_length(&body.description, MAX_DESCRIPTION_LENGTH) {
        return Err(ApiError::bad_request(format!("description must have 1 to {MAX_DESCRIPTION_LENGTH} characters")));
    }
    let quiz = state.quizzes.get(id, &host.id).await?.ok_or(ApiError::NotFound("quiz"))?;
    if quiz.questions.is_empty() {
        return Err(ApiError::bad_request("the quiz has no questions"));
    }
    let author_name = state.hosts.display_name(&host.token).await?;
    let submission_id = body.submission_id;
    state.hosts.use_publish_quota(&host.token, submission_id).await?;
    let submission = Submission {
        id: submission_id,
        host_id: &host.id,
        author_name: &author_name,
        title: &quiz.title,
        description: body.description.trim(),
        questions: &quiz.questions,
    };
    state.templates.submit(&submission).await?;
    // Until the moderation workflow exists, submissions go straight to the admins.
    state.templates.queue_for_review(submission_id, None).await?;
    Ok((StatusCode::ACCEPTED, Json(Submitted { id: submission_id })))
}

async fn list_submissions(State(templates): State<Templates>, host: Host) -> ApiResult<Json<Vec<Template>>> {
    Ok(Json(templates.submissions(&host.id).await?))
}

async fn browse(State(templates): State<Templates>, Query(search): Query<Search>) -> ApiResult<Json<Vec<Listing>>> {
    let search = search.q.as_deref().map(str::trim).filter(|text| !text.is_empty());
    Ok(Json(templates.browse(search).await?))
}

async fn get_template(State(templates): State<Templates>, Path(id): Path<Uuid>) -> ApiResult<Json<Preview>> {
    let template = templates.published(id).await?.ok_or(ApiError::NotFound("template"))?;
    Ok(Json(template.into()))
}

async fn copy_template(
    State(state): State<AppState>,
    host: Host,
    Path(id): Path<Uuid>,
) -> ApiResult<(StatusCode, Json<Quiz>)> {
    let max_quizzes = state.hosts.limits(&host.token).await?.max_quizzes;
    added(state.quizzes.copy_template(&host.id, id, max_quizzes).await?)
}

async fn rate(
    State(templates): State<Templates>,
    host: Host,
    Path(id): Path<Uuid>,
    Json(body): Json<Rating>,
) -> ApiResult<StatusCode> {
    if !STARS.contains(&body.stars) {
        return Err(ApiError::bad_request("stars must be 1 to 5"));
    }
    if !templates.rate(id, &host.id, body.stars).await? {
        return Err(ApiError::NotFound("template"));
    }
    Ok(StatusCode::NO_CONTENT)
}

async fn review_queue(State(templates): State<Templates>, _: Admin) -> ApiResult<Json<Vec<Template>>> {
    Ok(Json(templates.review_queue().await?))
}

async fn review(
    State(templates): State<Templates>,
    _: Admin,
    Path(id): Path<Uuid>,
    Json(body): Json<Review>,
) -> ApiResult<StatusCode> {
    templates.review_token(id).await?.ok_or(ApiError::NotFound("submission"))?;
    let decided = match body {
        Review::Approve => templates.mark_published(id).await?,
        Review::Reject { reason } if !has_length(&reason, MAX_REASON_LENGTH) => {
            return Err(ApiError::bad_request(format!("reason must have 1 to {MAX_REASON_LENGTH} characters")));
        }
        Review::Reject { reason } => templates.reject(id, &reason).await?,
    };
    if !decided {
        return Err(ApiError::conflict("already_decided", "another admin has already decided"));
    }
    Ok(StatusCode::NO_CONTENT)
}

async fn list_results(State(results): State<Results>, host: Host) -> ApiResult<Json<Vec<GameResult>>> {
    Ok(Json(results.list(&host.id).await?))
}

fn added(outcome: AddOutcome) -> ApiResult<(StatusCode, Json<Quiz>)> {
    match outcome {
        AddOutcome::Added(quiz) => Ok((StatusCode::CREATED, Json(quiz))),
        AddOutcome::LimitReached => Err(ApiError::conflict("quiz_limit_reached", "your plan allows no more quizzes")),
        AddOutcome::NoTemplate => Err(ApiError::NotFound("template")),
    }
}
