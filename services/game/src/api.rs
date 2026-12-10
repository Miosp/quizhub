//! HTTP API. Hosts use a bearer token; players a guest session ID that the BFF has verified.

use axum::extract::{FromRef, FromRequestParts, Path, State};
use axum::http::StatusCode;
use axum::http::request::Parts;
use axum::routing::{get, post};
use axum::{Json, Router};
use common::auth::{Host, TokenVerifier};
use common::error::{ApiError, ApiResult};
use common::quiz::MAX_QUESTIONS;
use common::settings::{Features, GameSettings, Resilience, Settings};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::domain::{Answer, Game, Phase, Player, Question, clean_nickname, now_ms};
use crate::store::{JoinOutcome, Store};
use crate::upstream::Upstream;
use crate::workflow::Workflow;

const GUEST_SESSION_HEADER: &str = "x-guest-session";
const PIN_LENGTH: usize = 6;
const LEADERBOARD_SIZE: usize = 5;

#[derive(Debug, Clone, FromRef)]
pub struct AppState {
    pub store: Store,
    pub verifier: TokenVerifier,
    pub settings: Settings,
    pub upstream: Upstream,
    pub workflow: Workflow,
}

pub fn router(state: AppState) -> Router {
    Router::new()
        .route("/ready", get(ready))
        .route("/games", post(create))
        .route("/games/{id}", get(host_view))
        .route("/games/{id}/prepare", post(prepare))
        .route("/games/{id}/start", post(start))
        .route("/games/{id}/skip", post(skip))
        .route("/games/{id}/players", post(join))
        .route("/games/{id}/me", get(player_view))
        .route("/games/{id}/answers", post(answer))
        .route("/pins/{pin}", get(find_by_pin))
        .with_state(state)
}

/// Guest session of a player.
struct Guest(String);

impl<S: Send + Sync> FromRequestParts<S> for Guest {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, _: &S) -> Result<Self, ApiError> {
        let header = parts.headers.get(GUEST_SESSION_HEADER).and_then(|value| value.to_str().ok());
        let id = header.and_then(|value| Uuid::parse_str(value).ok()).ok_or(ApiError::Unauthorized)?;
        Ok(Self(id.to_string()))
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateGame {
    quiz_id: Uuid,
}

#[derive(Deserialize)]
struct JoinGame {
    nickname: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SkipPhase {
    phase: Phase,
    question_index: u32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SubmitAnswer {
    question_index: u32,
    option: u32,
}

/// Question as shown to clients; the answer is only revealed once the question is closed.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct QuestionView {
    text: String,
    image_key: Option<String>,
    options: Vec<String>,
    correct_option: Option<u32>,
}

impl QuestionView {
    fn new(question: Question, phase: Phase) -> Self {
        Self {
            text: question.text,
            image_key: question.image_key,
            correct_option: (phase != Phase::Open).then_some(question.correct_option),
            options: question.options,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GameView {
    id: String,
    title: String,
    phase: Phase,
    player_count: u32,
    max_players: u32,
    question_index: u32,
    question_count: u32,
    phase_ends_at: u64,
    /// Lets clients compute the remaining time without trusting their own clock.
    server_time: u64,
    question: Option<QuestionView>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PlayerState {
    game: GameView,
    nickname: String,
    score: u64,
    answered_option: Option<u32>,
    poll_interval_ms: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HostState {
    game: GameView,
    pin: String,
    prepared: bool,
    start_requested: bool,
    answer_count: usize,
    /// Answers per option of the current question, once it is closed.
    distribution: Option<Vec<usize>>,
    leaderboard: Vec<LeaderboardRow>,
}

#[derive(Serialize)]
struct LeaderboardRow {
    nickname: String,
    score: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PinView {
    game_id: String,
    title: String,
    phase: Phase,
}

async fn ready(State(store): State<Store>) -> ApiResult<StatusCode> {
    store.ping().await.map_err(ApiError::Unavailable)?;
    Ok(StatusCode::OK)
}

async fn create(
    State(state): State<AppState>,
    host: Host,
    Json(body): Json<CreateGame>,
) -> ApiResult<(StatusCode, Json<GameView>)> {
    let quiz_id = body.quiz_id.to_string();
    let (quiz, plan) = tokio::try_join!(state.upstream.quiz(&quiz_id, &host.token), state.upstream.plan(&host.token))?;
    if quiz.questions.is_empty() || quiz.questions.len() > MAX_QUESTIONS {
        return Err(ApiError::bad_request(format!("a playable quiz has 1 to {MAX_QUESTIONS} questions")));
    }
    let (settings, features): (GameSettings, Features) =
        tokio::join!(state.settings.get::<GameSettings>(), state.settings.get::<Features>());
    let mut game = Game {
        id: Uuid::new_v4().to_string(),
        pin: String::new(),
        host_id: host.id,
        quiz_id,
        source_template_id: quiz.source_template_id,
        title: quiz.title,
        max_players: plan.limits.max_players,
        player_count: 0,
        question_count: quiz.questions.len() as u32,
        answer_window_ms: u64::from(settings.answer_window_seconds) * 1000,
        reveal_ms: u64::from(settings.reveal_seconds) * 1000,
        double_points: features.double_points.enabled,
        phase: Phase::Lobby,
        question_index: 0,
        phase_started_at: 0,
        phase_ends_at: 0,
        prepared: false,
        start_requested: false,
    };
    state.store.create(&mut game, &quiz.questions).await?;
    Ok((StatusCode::CREATED, Json(game_view(&state.store, &game).await?)))
}

async fn find_by_pin(State(store): State<Store>, Path(pin): Path<String>) -> ApiResult<Json<PinView>> {
    if pin.len() != PIN_LENGTH || !pin.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(ApiError::NotFound("game"));
    }
    let id = store.game_id_by_pin(&pin).await?.ok_or(ApiError::NotFound("game"))?;
    let game = load(&store, &id).await?;
    Ok(Json(PinView { game_id: id, title: game.title, phase: game.phase }))
}

async fn host_view(State(store): State<Store>, host: Host, Path(id): Path<Uuid>) -> ApiResult<Json<HostState>> {
    let id = id.to_string();
    let game = load_own(&store, &id, &host).await?;
    let view = game_view(&store, &game).await?;
    let answers = match game.phase {
        Phase::Open | Phase::Closed => store.answers(&id, game.question_index).await?,
        Phase::Lobby | Phase::Finished | Phase::Aborted => Vec::new(),
    };
    let distribution = view.question.as_ref().filter(|_| game.phase == Phase::Closed).map(|question| {
        let count = |option: usize| answers.iter().filter(|answer| answer.option as usize == option).count();
        (0..question.options.len()).map(count).collect()
    });
    let leaderboard = match game.phase {
        Phase::Closed | Phase::Finished => leaderboard(store.players(&id).await?),
        Phase::Lobby | Phase::Open | Phase::Aborted => Vec::new(),
    };
    Ok(Json(HostState {
        game: view,
        pin: game.pin,
        prepared: game.prepared,
        start_requested: game.start_requested,
        answer_count: answers.len(),
        distribution,
        leaderboard,
    }))
}

async fn prepare(State(state): State<AppState>, host: Host, Path(id): Path<Uuid>) -> ApiResult<StatusCode> {
    let id = id.to_string();
    let game = load_own(&state.store, &id, &host).await?;
    if game.phase != Phase::Lobby {
        return Err(ApiError::conflict("not_in_lobby", "the game has already started"));
    }
    // Published before the flag is set, so a failed publish can be retried.
    if !game.prepared {
        state.workflow.prepare(&game).await?;
        state.store.mark_prepared(&id).await?;
    }
    Ok(StatusCode::ACCEPTED)
}

async fn start(State(state): State<AppState>, host: Host, Path(id): Path<Uuid>) -> ApiResult<StatusCode> {
    let id = id.to_string();
    let game = load_own(&state.store, &id, &host).await?;
    if let Some(token) = state.store.request_start(&id).await? {
        state.workflow.start(&state.store, &game, &host, &token).await?;
    } else if let Some(token) = state.store.pending_start(&id).await? {
        state.workflow.resume(&token).await?;
    } else {
        return Err(ApiError::conflict("not_startable", "the game is not prepared or has already started"));
    }
    Ok(StatusCode::ACCEPTED)
}

async fn skip(
    State(state): State<AppState>,
    host: Host,
    Path(id): Path<Uuid>,
    Json(body): Json<SkipPhase>,
) -> ApiResult<StatusCode> {
    let id = id.to_string();
    load_own(&state.store, &id, &host).await?;
    if let Some(token) = state.store.skip_phase(&id, body.phase, body.question_index).await? {
        state.workflow.resume(&token).await?;
    } else {
        let token = state.store.pending_skip(&id, body.phase, body.question_index).await?;
        if !state.workflow.resume(&token).await? {
            return Err(ApiError::conflict("nothing_to_skip", "there is no running wait to skip"));
        }
    }
    Ok(StatusCode::ACCEPTED)
}

async fn join(
    State(store): State<Store>,
    State(settings): State<Settings>,
    Guest(session_id): Guest,
    Path(id): Path<Uuid>,
    Json(body): Json<JoinGame>,
) -> ApiResult<Json<Player>> {
    let id = id.to_string();
    let player = Player { session_id, nickname: clean_nickname(&body.nickname)?, score: 0, scored_questions: 0 };
    let retry_budget = settings.get::<Resilience>().await.join_retry_budget();
    match store.join(&id, &player, retry_budget).await? {
        JoinOutcome::Joined(player) | JoinOutcome::AlreadyJoined(player) => Ok(Json(player)),
        JoinOutcome::Rejected => Err(ApiError::conflict("game_full", "the game is full or not joinable")),
        JoinOutcome::Busy => Err(ApiError::Unavailable(anyhow::anyhow!("join retries exhausted"))),
    }
}

async fn player_view(
    State(state): State<AppState>,
    Guest(session_id): Guest,
    Path(id): Path<Uuid>,
) -> ApiResult<Json<PlayerState>> {
    let id = id.to_string();
    let store = &state.store;
    let (game, player) = tokio::try_join!(store.game(&id), store.player(&id, &session_id))?;
    let game = game.ok_or(ApiError::NotFound("game"))?;
    let player = player.ok_or(ApiError::NotFound("player"))?;
    let (view, answer, settings) = tokio::join!(
        game_view(store, &game),
        store.answer(&id, game.question_index, &session_id),
        state.settings.get::<GameSettings>(),
    );
    Ok(Json(PlayerState {
        game: view?,
        nickname: player.nickname,
        score: player.score,
        answered_option: answer?.map(|answer| answer.option),
        poll_interval_ms: settings.poll_interval_ms,
    }))
}

async fn answer(
    State(state): State<AppState>,
    Guest(session_id): Guest,
    Path(id): Path<Uuid>,
    Json(body): Json<SubmitAnswer>,
) -> ApiResult<StatusCode> {
    let id = id.to_string();
    let store = &state.store;
    let (game, player, question, features) = tokio::join!(
        store.game(&id),
        store.player(&id, &session_id),
        store.question(&id, body.question_index),
        state.settings.get::<Features>(),
    );
    let game = game?.ok_or(ApiError::NotFound("game"))?;
    player?.ok_or(ApiError::NotFound("player"))?;
    let question = question?.ok_or(ApiError::NotFound("question"))?;
    if body.option as usize >= question.options.len() {
        return Err(ApiError::bad_request("unknown option"));
    }
    if features.answer_check_v2.enabled {
        broken_answer_check(body.option)?;
    }
    let now = now_ms();
    if !game.accepts_answer(body.question_index, now) {
        return Err(ApiError::conflict("question_closed", "this question does not accept answers"));
    }
    let answer = Answer { session_id, option: body.option, answered_at: now, opened_at: game.phase_started_at };
    if !store.submit_answer(&id, body.question_index, &answer).await? {
        return Err(ApiError::conflict("already_answered", "you have already answered this question"));
    }
    Ok(StatusCode::ACCEPTED)
}

/// Fails for every other option, to demonstrate that a bad flag is rolled back automatically.
fn broken_answer_check(option: u32) -> ApiResult<()> {
    if option % 2 == 1 {
        return Err(ApiError::Internal(anyhow::anyhow!("answer_check_v2 failed")));
    }
    Ok(())
}

async fn load(store: &Store, id: &str) -> ApiResult<Game> {
    store.game(id).await?.ok_or(ApiError::NotFound("game"))
}

async fn load_own(store: &Store, id: &str, host: &Host) -> ApiResult<Game> {
    let game = load(store, id).await?;
    game.check_host(&host.id)?;
    Ok(game)
}

async fn game_view(store: &Store, game: &Game) -> ApiResult<GameView> {
    let question = match game.phase {
        Phase::Open | Phase::Closed => store.question(&game.id, game.question_index).await?,
        Phase::Lobby | Phase::Finished | Phase::Aborted => None,
    };
    Ok(GameView {
        id: game.id.clone(),
        title: game.title.clone(),
        phase: game.phase,
        player_count: game.player_count,
        max_players: game.max_players,
        question_index: game.question_index,
        question_count: game.question_count,
        phase_ends_at: game.phase_ends_at,
        server_time: now_ms(),
        question: question.map(|question| QuestionView::new(question, game.phase)),
    })
}

fn leaderboard(mut players: Vec<Player>) -> Vec<LeaderboardRow> {
    players.sort_by(|a, b| b.score.cmp(&a.score).then_with(|| a.nickname.cmp(&b.nickname)));
    let rows = players.into_iter().take(LEADERBOARD_SIZE);
    rows.map(|player| LeaderboardRow { nickname: player.nickname, score: player.score }).collect()
}
