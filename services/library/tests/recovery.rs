//! Interrupted workflows, decisions and databases. Needs PostgreSQL: `docker compose up -d --wait`.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use aws_sdk_sfn::config::{BehaviorVersion, Credentials, Region};
use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::{Json, Router};
use common::auth::TokenVerifier;
use common::quiz::Question;
use common::settings::Settings;
use library::api::{AppState, router};
use library::commands::Consumer;
use library::quizzes::{AddOutcome, Quizzes};
use library::results::Results;
use library::templates::{Decision, Submission, Templates};
use library::upstream::Hosts;
use library::workflow::{Publishing, Workflow};
use reqwest::Method;
use serde_json::{Value, json};
use sqlx::PgPool;
use sqlx::migrate::Migrator;
use sqlx::postgres::PgPoolOptions;
use testkit::{CLIENT_ID, Issuer, spawn};
use uuid::Uuid;

const APPROVE: &str = r#"{"decision": "approve"}"#;

/// Step Functions over HTTP, so that calls can be slow, refused or cut off.
#[derive(Clone, Default)]
struct StepFunctions {
    delay: Duration,
    /// Error answered to every `SendTaskSuccess`.
    error: Arc<Mutex<Option<&'static str>>>,
    calls: Arc<Mutex<Vec<(String, Value)>>>,
}

impl StepFunctions {
    async fn call(
        State(this): State<Self>,
        headers: HeaderMap,
        body: Bytes,
    ) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
        let body = serde_json::from_slice(&body).unwrap();
        tokio::time::sleep(this.delay).await;
        let target = headers["x-amz-target"].to_str().unwrap();
        let operation = target.rsplit('.').next().unwrap().to_owned();
        let error = (*this.error.lock().unwrap()).filter(|_| operation == "SendTaskSuccess");
        this.calls.lock().unwrap().push((operation, body));
        match error {
            Some(error) => Err((StatusCode::BAD_REQUEST, Json(json!({ "__type": error })))),
            None => Ok(Json(json!({ "executionArn": "arn", "startDate": 0 }))),
        }
    }

    fn take(&self) -> Vec<(String, Value)> {
        std::mem::take(&mut self.calls.lock().unwrap())
    }
}

struct App {
    pool: PgPool,
    templates: Templates,
    consumer: Consumer,
    sfn: StepFunctions,
    url: String,
    issuer: Issuer,
}

impl App {
    async fn start(sfn: StepFunctions) -> Self {
        let pool = testkit::database(&sqlx::migrate!("../migrate/migrations/library")).await;
        Self::with(pool, sfn).await
    }

    async fn with(pool: PgPool, sfn: StepFunctions) -> Self {
        let endpoint = spawn(Router::new().fallback(StepFunctions::call).with_state(sfn.clone())).await;
        let config = aws_sdk_sfn::Config::builder()
            .behavior_version(BehaviorVersion::latest())
            .region(Region::new("eu-central-1"))
            .credentials_provider(Credentials::new("test", "test", None, None, "test"))
            .endpoint_url(endpoint)
            .build();
        let client = aws_sdk_sfn::Client::from_conf(config);
        let templates = Templates::new(pool.clone());
        let publishing = Publishing::new(client, "machine".into(), templates.clone());
        let queue = aws_sdk_sqs::Config::builder()
            .behavior_version(BehaviorVersion::latest())
            .region(Region::new("eu-central-1"))
            .build();
        let consumer = Consumer {
            queue: aws_sdk_sqs::Client::from_conf(queue),
            queue_url: "queue".into(),
            templates: templates.clone(),
            results: Results::new(pool.clone()),
            publishing: publishing.clone(),
            settings: Settings::defaults(),
        };
        let http = reqwest::Client::new();
        let issuer = Issuer::start().await;
        let profile =
            json!({ "displayName": "Ala", "limits": { "max_players": 1, "max_quizzes": 9, "publish_per_month": 9 } });
        let hosts = Router::new().fallback(move || async move { Json(profile) });
        let url = spawn(router(AppState {
            quizzes: Quizzes::new(pool.clone()),
            templates: templates.clone(),
            results: Results::new(pool.clone()),
            hosts: Hosts::new(http.clone(), Settings::defaults(), spawn(hosts).await),
            verifier: TokenVerifier::new(http, issuer.url.clone(), issuer.jwks_url(), CLIENT_ID.into()),
            workflow: Workflow::Aws(publishing),
        }))
        .await;
        Self { pool, templates, consumer, sfn, url, issuer }
    }

    async fn submit(&self) -> Uuid {
        let id = Uuid::new_v4();
        let questions = [question()];
        let submission = Submission {
            id,
            host_id: "author",
            author_name: "Ala",
            title: "Cloud",
            description: "d",
            questions: &questions,
        };
        self.templates.submit(&submission).await.unwrap();
        self.consumer.publishing.start_first(id).await.unwrap();
        id
    }

    /// A submission of attempt 1 that waits for a decision.
    async fn in_review(&self) -> Uuid {
        let id = self.submit().await;
        self.command("QueueForReview", id, 1, "token").await;
        self.sfn.take();
        id
    }

    async fn command(&self, command: &str, id: Uuid, attempt: i32, token: &str) {
        let payload = json!({ "submissionId": id, "attempt": attempt });
        self.handle(json!({ "command": command, "taskToken": token, "payload": payload })).await;
    }

    async fn handle(&self, body: Value) {
        self.consumer.handle(&body.to_string()).await.unwrap();
    }

    async fn sweep(&self) {
        self.handle(json!({ "command": "Sweep", "payload": {} })).await;
    }

    async fn request(&self, method: Method, path: &str, host: &str, body: &str) -> (u16, Value) {
        let request = reqwest::Client::new().request(method, format!("{}{path}", self.url));
        let request =
            request.bearer_auth(self.issuer.token(host, &["admin"])).header("content-type", "application/json");
        let response = request.body(body.to_owned()).send().await.unwrap();
        (response.status().as_u16(), response.json().await.unwrap_or_default())
    }

    async fn review(&self, id: Uuid, decision: &str) -> u16 {
        self.request(Method::POST, &format!("/moderation/{id}"), "admin", decision).await.0
    }

    async fn sql(&self, statement: &'static str) {
        sqlx::query(statement).execute(&self.pool).await.unwrap();
    }

    async fn text(&self, statement: &'static str) -> Option<String> {
        sqlx::query_scalar(statement).fetch_one(&self.pool).await.unwrap()
    }

    async fn status(&self) -> String {
        self.text("SELECT status FROM templates").await.unwrap()
    }
}

fn question() -> Question {
    Question { text: "?".into(), image_key: None, options: vec!["a".into(), "b".into()], correct_option: 1 }
}

fn approval(token: &str) -> Vec<(String, Value)> {
    let output = json!({ "decision": "approve" }).to_string();
    vec![("SendTaskSuccess".to_owned(), json!({ "taskToken": token, "output": output }))]
}

#[tokio::test]
async fn a_sweep_queues_submissions_whose_checks_never_ended() {
    let app = App::start(StepFunctions::default()).await;
    app.submit().await;
    app.sql("UPDATE templates SET execution_started_at = now() - interval '10 minutes'").await;
    app.sweep().await;
    assert_eq!(app.status().await, "pending", "the checks may still run");
    app.sql("UPDATE templates SET execution_started_at = now() - interval '1 day'").await;
    app.sweep().await;
    assert_eq!(app.status().await, "in_review");
}

#[tokio::test]
async fn a_decision_is_delivered_after_the_caller_has_gone() {
    let app = App::start(StepFunctions { delay: Duration::from_millis(400), ..Default::default() }).await;
    let id = app.in_review().await;
    let request =
        reqwest::Client::new().post(format!("{}/moderation/{id}", app.url)).timeout(Duration::from_millis(150));
    let request = request.bearer_auth(app.issuer.token("admin", &["admin"])).header("content-type", "application/json");
    request.body(APPROVE).send().await.unwrap_err();
    // The slow server only notes calls whose client has waited for them.
    tokio::time::sleep(Duration::from_millis(1200)).await;
    assert_eq!(app.sfn.take(), approval("token"));
    assert_eq!(app.review(id, APPROVE).await, 204);
    assert_eq!(app.sfn.take(), [], "delivered once");
}

#[tokio::test]
async fn an_interrupted_decision_is_sent_again_by_a_repeat_or_a_sweep() {
    for repeat in [true, false] {
        let app = App::start(StepFunctions::default()).await;
        let id = app.in_review().await;
        // As left behind by a task that was killed before it could send the decision.
        app.sql(r#"UPDATE templates SET decision = '{"decision": "approve"}', decided_at = now()"#).await;
        assert_eq!(app.review(id, r#"{"decision": "reject", "reason": "r"}"#).await, 409);
        app.sweep().await;
        assert_eq!(app.sfn.take(), [], "may still be under way");
        if repeat {
            assert_eq!(app.review(id, APPROVE).await, 204);
        } else {
            app.sql("UPDATE templates SET decided_at = now() - interval '2 minutes'").await;
            app.sweep().await;
        }
        assert_eq!(app.sfn.take(), approval("token"));
        app.sweep().await;
        assert_eq!(app.sfn.take(), []);
    }
}

#[tokio::test]
async fn repeated_decisions_run_the_workflow_once() {
    let app = App::start(StepFunctions { delay: Duration::from_millis(50), ..Default::default() }).await;
    let id = app.in_review().await;
    let statuses = futures::future::join_all((0..4).map(|_| app.review(id, APPROVE))).await;
    assert_eq!(statuses, [204; 4]);
    assert_eq!(app.sfn.take(), approval("token"));
    app.command("MarkPublished", id, 1, "publish").await;
    assert_eq!(app.review(id, APPROVE).await, 204, "the repeat of a decision that was carried out");
    assert_eq!(app.review(id, r#"{"decision": "reject", "reason": "r"}"#).await, 404);
}

#[tokio::test]
async fn only_one_of_two_different_decisions_wins() {
    let app = App::start(StepFunctions::default()).await;
    for _ in 0..10 {
        let id = app.in_review().await;
        let (approve, reject) =
            tokio::join!(app.review(id, APPROVE), app.review(id, r#"{"decision": "reject", "reason": "r"}"#));
        assert!([(204, 409), (409, 204)].contains(&(approve, reject)), "{approve} {reject}");
        assert_eq!(app.sfn.take().len(), 1);
    }
}

#[tokio::test]
async fn a_failed_delivery_takes_back_its_own_decision_only() {
    let app = App::start(StepFunctions::default()).await;
    let id = app.in_review().await;
    *app.sfn.error.lock().unwrap() = Some("InvalidOutput");
    assert_eq!(app.review(id, APPROVE).await, 503);
    assert_eq!(app.text("SELECT decision::text FROM templates").await, None);
    *app.sfn.error.lock().unwrap() = None;
    assert_eq!(app.review(id, r#"{"decision": "reject", "reason": "r"}"#).await, 204);
}

#[tokio::test]
async fn commands_of_older_attempts_are_ignored() {
    let app = App::start(StepFunctions::default()).await;
    let id = app.in_review().await;
    *app.sfn.error.lock().unwrap() = Some("TaskTimedOut");
    assert_eq!(app.review(id, APPROVE).await, 204, "starts attempt 2");
    *app.sfn.error.lock().unwrap() = None;
    app.sfn.take();

    app.command("ReturnToQueue", id, 1, "late").await;
    assert_eq!(app.sfn.take()[0].1, json!({ "taskToken": "late", "output": r#"{"changed":false}"# }));
    app.command("QueueForReview", id, 1, "old").await;
    let (operation, body) = app.sfn.take().remove(0);
    assert_eq!((operation.as_str(), &body["error"]), ("SendTaskFailure", &json!("NotInReview")));
    app.command("QueueForReview", id, 2, "new").await;
    assert_eq!(app.sfn.take(), approval("new"));
}

#[tokio::test]
async fn an_attempt_whose_start_was_not_recorded_is_learned_from_its_commands() {
    let app = App::start(StepFunctions::default()).await;
    let id = app.submit().await;
    app.command("QueueForReview", id, 3, "token").await;
    app.command("ReturnToQueue", id, 3, "token").await;
    app.sfn.take();
    assert_eq!(app.review(id, APPROVE).await, 204);
    assert_eq!(app.sfn.take()[0].1["name"], format!("{id}-4"));
}

#[tokio::test]
async fn a_submission_can_be_repeated_but_not_changed() {
    let app = App::start(StepFunctions::default()).await;
    let quizzes = Quizzes::new(app.pool.clone());
    let Ok(AddOutcome::Added(quiz)) = quizzes.create("author", "Quiz", &[question()], 9).await else { panic!() };
    let id = Uuid::new_v4();
    let path = format!("/quizzes/{}/publish", quiz.id);
    let publish = async |description: &str| {
        let body = json!({ "submissionId": id, "description": description }).to_string();
        let (status, body) = app.request(Method::POST, &path, "author", &body).await;
        (status, body["error"].as_str().map(str::to_owned))
    };
    let changed = (409, Some("submission_changed".to_owned()));
    assert_eq!(publish("d").await, (202, None));
    assert_eq!(publish(" d ").await, (202, None));
    assert_eq!(publish("other").await, changed);
    quizzes.update(quiz.id, "author", "Title", &[question()]).await.unwrap();
    assert_eq!(publish("d").await, changed);
    quizzes.update(quiz.id, "author", "Quiz", &[question(), question()]).await.unwrap();
    assert_eq!(publish("d").await, changed);
}

#[tokio::test]
async fn an_unreachable_database_answers_503() {
    let refused = PgPoolOptions::new()
        .acquire_timeout(Duration::from_millis(500))
        .connect_lazy("postgres://x@127.0.0.1:1/x")
        .unwrap();
    let closed = PgPoolOptions::new().connect_lazy("postgres://x@127.0.0.1:1/x").unwrap();
    closed.close().await;
    for pool in [refused, closed] {
        let app = App::with(pool, StepFunctions::default()).await;
        let (status, body) = app.request(Method::GET, "/quizzes", "author", "").await;
        assert_eq!((status, &body["error"]), (503, &json!("unavailable")));
    }
}

#[tokio::test]
async fn a_database_that_fails_over_answers_503() {
    let app = App::start(StepFunctions::default()).await;
    for code in ["57P01", "57P02", "57P03", "08006", "25006", "P0001"] {
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "CREATE OR REPLACE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS
             $$ BEGIN RAISE EXCEPTION 'refused' USING ERRCODE = '{code}'; END $$"
        )))
        .execute(&app.pool)
        .await
        .unwrap();
        app.sql("CREATE OR REPLACE TRIGGER refuse BEFORE INSERT ON quizzes EXECUTE FUNCTION refuse()").await;
        let body = json!({ "title": "Quiz", "questions": [question()] }).to_string();
        let expected = if code == "P0001" { 500 } else { 503 };
        assert_eq!(app.request(Method::POST, "/quizzes", "author", &body).await.0, expected, "{code}");
    }
}

#[tokio::test]
async fn a_sweep_does_nothing_before_the_first_migration() {
    let empty = testkit::database(&Migrator::DEFAULT).await;
    let missing = PgPoolOptions::new().connect_lazy_with((*empty.connect_options()).clone().database("missing"));
    for pool in [empty, missing] {
        App::with(pool, StepFunctions::default()).await.sweep().await;
    }
    let refused = PgPoolOptions::new().acquire_timeout(Duration::from_millis(500));
    let refused = refused.connect_lazy("postgres://x@127.0.0.1:1/x").unwrap();
    let app = App::with(refused, StepFunctions::default()).await;
    let body = json!({ "command": "Sweep", "payload": {} }).to_string();
    assert!(app.consumer.handle(&body).await.is_err(), "an unreachable database is tried again");
}

#[tokio::test]
async fn only_the_exact_undelivered_decision_is_taken_back() {
    let app = App::start(StepFunctions::default()).await;
    let id = app.in_review().await;
    let decided_at = app.templates.decide(id, &Decision::Approve).await.unwrap().unwrap();
    let undo = async |decision: &Decision, at| app.templates.undo_decision(id, decision, at).await.unwrap();
    assert!(!undo(&Decision::Reject { reason: "r".into() }, decided_at).await);
    assert!(!undo(&Decision::Approve, decided_at - chrono::Duration::seconds(1)).await);
    app.command("QueueForReview", id, 1, "token").await;
    assert!(!undo(&Decision::Approve, decided_at).await, "delivered");
    app.sql("UPDATE templates SET decision_delivered = false").await;
    assert!(undo(&Decision::Approve, decided_at).await);
}
