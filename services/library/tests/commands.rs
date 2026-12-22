//! Commands and reviews with a workflow. Needs PostgreSQL: `docker compose up -d --wait`.

use std::sync::{Arc, Mutex};

use aws_sdk_sfn::error::ErrorMetadata;
use aws_sdk_sfn::operation::send_task_failure::SendTaskFailureOutput;
use aws_sdk_sfn::operation::send_task_success::{SendTaskSuccessError, SendTaskSuccessOutput};
use aws_sdk_sfn::operation::start_execution::{StartExecutionError, StartExecutionOutput};
use aws_sdk_sfn::primitives::DateTime;
use aws_sdk_sfn::types::error::{ExecutionAlreadyExists, StateMachineDoesNotExist, TaskTimedOut};
use aws_sdk_sqs::operation::delete_message::DeleteMessageOutput;
use aws_sdk_sqs::operation::receive_message::ReceiveMessageOutput;
use aws_sdk_sqs::types::Message;
use aws_smithy_mocks::{Rule, RuleMode, mock, mock_client};
use axum::Json;
use axum::routing::get;
use common::auth::TokenVerifier;
use common::quiz::Question;
use common::settings::Settings;
use library::api::{AppState, router};
use library::commands::Consumer;
use library::quizzes::Quizzes;
use library::results::Results;
use library::templates::{Decision, Queued, ReviewTask, Submission, Templates};
use library::upstream::Hosts;
use library::workflow::{Publishing, Workflow};
use reqwest::StatusCode;
use serde_json::{Value, json};
use sqlx::PgPool;
use testkit::{CLIENT_ID, Issuer};
use uuid::Uuid;

/// What the workflow was told: started executions and answered tasks.
type Log = Arc<Mutex<Vec<(String, Value)>>>;

struct App {
    pool: PgPool,
    templates: Templates,
    consumer: Consumer,
    log: Log,
}

#[derive(Clone, Copy, PartialEq)]
enum Sfn {
    Works,
    /// Executions exist already and tasks no longer wait.
    Gone,
    Fails,
}

impl App {
    async fn start(sfn: Sfn) -> Self {
        Self::with(sfn, Settings::defaults(), &[]).await
    }

    async fn with(sfn: Sfn, settings: Settings, queue: &[&Rule]) -> Self {
        let pool = testkit::database(&sqlx::migrate!("../migrate/migrations/library")).await;
        let templates = Templates::new(pool.clone());
        let log = Log::default();
        let rules = sfn_rules(sfn, &log);
        let client = mock_client!(aws_sdk_sfn, RuleMode::MatchAny, &rules.each_ref());
        let consumer = Consumer {
            queue: mock_client!(aws_sdk_sqs, RuleMode::MatchAny, queue),
            queue_url: "queue".into(),
            templates: templates.clone(),
            results: Results::new(pool.clone()),
            publishing: Publishing::new(client, "machine".into(), templates.clone()),
            settings,
        };
        Self { pool, templates, consumer, log }
    }

    async fn submit(&self, title: &str) -> Uuid {
        self.submit_as("author", title).await
    }

    async fn submit_as(&self, host_id: &str, title: &str) -> Uuid {
        let id = Uuid::new_v4();
        let image_key = Some("resized/a.jpg".to_owned());
        let question =
            Question { text: "?".into(), image_key, options: vec!["a".into(), "b".into()], correct_option: 1 };
        let questions = [question.clone(), question];
        let submission = Submission { id, host_id, author_name: "Ala", title, description: "d", questions: &questions };
        self.templates.submit(&submission).await.unwrap();
        id
    }

    async fn in_review(&self, token: Option<&str>) -> Uuid {
        let id = self.submit("Cloud").await;
        self.consumer.publishing.start_first(id).await.unwrap();
        let task = token.map(|token| ReviewTask { attempt: 1, token });
        self.templates.queue_for_review(id, task).await.unwrap();
        self.log.lock().unwrap().clear();
        id
    }

    async fn command(&self, command: &str, payload: Value) -> anyhow::Result<()> {
        let body = json!({ "command": command, "taskToken": "token", "payload": payload });
        self.consumer.handle(&body.to_string()).await
    }

    /// Returns the reply to a command about a submission.
    async fn reply(&self, command: &str, id: Uuid) -> Vec<(String, Value)> {
        self.command(command, json!({ "submissionId": id, "reason": "why", "attempt": 1 })).await.unwrap();
        self.take_log()
    }

    async fn decide(&self, id: Uuid, decision: &Decision) -> anyhow::Result<()> {
        assert!(self.consumer.publishing.decide(id, decision).await?, "is in review");
        Ok(())
    }

    fn take_log(&self) -> Vec<(String, Value)> {
        std::mem::take(&mut self.log.lock().unwrap())
    }

    async fn attempt(&self, id: Uuid) -> i32 {
        self.templates.submitted(id).await.unwrap().unwrap().attempt
    }

    async fn status(&self, id: Uuid) -> String {
        sqlx::query_scalar("SELECT status FROM templates WHERE id = $1").bind(id).fetch_one(&self.pool).await.unwrap()
    }
}

fn sfn_rules(sfn: Sfn, log: &Log) -> [Rule; 3] {
    let record = |log: &Log, key: &str, value: &str| {
        log.lock().unwrap().push((key.to_owned(), serde_json::from_str(value).unwrap_or_else(|_| json!(value))));
    };
    let (start, success, failure) = (log.clone(), log.clone(), log.clone());
    let start = mock!(aws_sdk_sfn::Client::start_execution).match_requests(move |request| {
        record(&start, request.name().unwrap(), request.input().unwrap());
        true
    });
    let success = mock!(aws_sdk_sfn::Client::send_task_success).match_requests(move |request| {
        record(&success, request.task_token().unwrap(), request.output().unwrap());
        true
    });
    let failure = mock!(aws_sdk_sfn::Client::send_task_failure).match_requests(move |request| {
        record(&failure, request.task_token().unwrap(), request.error().unwrap());
        true
    });
    let failure = failure.then_output(|| SendTaskFailureOutput::builder().build());
    let started =
        || StartExecutionOutput::builder().execution_arn("arn").start_date(DateTime::from_secs(0)).build().unwrap();
    match sfn {
        Sfn::Works => {
            [start.then_output(started), success.then_output(|| SendTaskSuccessOutput::builder().build()), failure]
        }
        Sfn::Gone => [
            start.then_error(|| {
                StartExecutionError::ExecutionAlreadyExists(ExecutionAlreadyExists::builder().message("").build())
            }),
            success.then_error(|| {
                let code = ErrorMetadata::builder().code("TaskTimedOut").build();
                SendTaskSuccessError::TaskTimedOut(TaskTimedOut::builder().message("").meta(code).build())
            }),
            failure,
        ],
        Sfn::Fails => [
            start.then_error(|| {
                StartExecutionError::StateMachineDoesNotExist(StateMachineDoesNotExist::builder().message("").build())
            }),
            success.then_error(|| SendTaskSuccessError::unhandled("broken")),
            failure,
        ],
    }
}

fn answer(output: Value) -> Vec<(String, Value)> {
    vec![("token".to_owned(), output)]
}

fn reject() -> Decision {
    Decision::Reject { reason: "off topic".into() }
}

#[tokio::test]
async fn a_submission_is_started_once_under_its_name() {
    let app = App::start(Sfn::Works).await;
    let id = app.submit("Cloud").await;
    for _ in 0..2 {
        app.consumer.publishing.start_first(id).await.unwrap();
    }
    let input = json!({
        "submissionId": id, "attempt": 1, "skipChecks": false,
        "texts": ["Ala", "Cloud", "d", "?", "a", "b", "?", "a", "b"], "imageKeys": ["resized/a.jpg"],
    });
    assert_eq!(app.take_log(), [(format!("{id}-1"), input)]);
    assert_eq!(app.attempt(id).await, 1);
}

#[tokio::test]
async fn an_execution_that_already_exists_counts_as_started() {
    let app = App::start(Sfn::Gone).await;
    let id = app.submit("Cloud").await;
    app.consumer.publishing.start_first(id).await.unwrap();
    assert_eq!(app.attempt(id).await, 1);
}

#[tokio::test]
async fn a_sweep_starts_forgotten_submissions_and_fails_if_one_start_fails() {
    for (sfn, attempt) in [(Sfn::Works, 1), (Sfn::Fails, 0)] {
        let app = App::start(sfn).await;
        let ids = [app.submit("A").await, app.submit("B").await];
        sqlx::query("UPDATE templates SET submitted_at = now() - interval '1 hour'").execute(&app.pool).await.unwrap();
        let body = json!({ "command": "Sweep", "payload": {} }).to_string();
        assert_eq!(app.consumer.handle(&body).await.is_ok(), sfn == Sfn::Works);
        assert_eq!(app.take_log().len(), ids.len(), "one failure does not stop the others");
        for id in ids {
            assert_eq!(app.attempt(id).await, attempt);
        }
    }
}

#[tokio::test]
async fn commands_reply_and_can_be_repeated() {
    let app = App::start(Sfn::Works).await;
    let original = app.in_review(None).await;
    assert_eq!(app.reply("MarkPublished", original).await, answer(json!({})));
    assert_eq!(app.reply("MarkPublished", original).await, answer(json!({})));
    assert_eq!(app.reply("Reject", original).await, answer(json!({ "status": "published" })), "stays published");
    assert_eq!(app.reply("ReturnToQueue", original).await, answer(json!({ "changed": false })));
    assert_eq!(app.status(original).await, "published");

    let copy = app.submit_as("other", "Cloud").await;
    assert_eq!(app.reply("DuplicateCheck", copy).await, answer(json!({ "duplicateOf": original })));
    assert_eq!(app.reply("DuplicateCheck", original).await, answer(json!({ "duplicateOf": null })));
    assert_eq!(app.reply("Reject", copy).await, answer(json!({ "status": "rejected" })));
    assert_eq!(app.reply("Reject", copy).await, answer(json!({ "status": "rejected" })), "the same answer again");
    assert_eq!(app.reply("MarkPublished", copy).await, answer(json!("NotInReview")));
    assert_eq!(app.reply("QueueForReview", copy).await, answer(json!("NotInReview")), "does not wait for nothing");
}

#[tokio::test]
async fn an_approval_goes_through_the_token_and_publishes_nothing_itself() {
    let app = App::start(Sfn::Works).await;
    let id = app.in_review(Some("token")).await;
    app.decide(id, &Decision::Approve).await.unwrap();
    assert_eq!(app.take_log(), answer(json!({ "decision": "approve" })));
    assert_eq!(app.status(id).await, "in_review");
    assert_eq!(app.templates.decide(id, &reject()).await.unwrap(), None, "the first decision wins");
    let redelivered =
        app.templates.queue_for_review(id, Some(ReviewTask { attempt: 1, token: "token" })).await.unwrap();
    assert_eq!(redelivered, Queued::Decided(Decision::Approve));
}

#[tokio::test]
async fn a_decision_without_a_waiting_workflow_starts_the_next_attempt_and_answers_it() {
    for (sfn, token) in [(Sfn::Works, None), (Sfn::Gone, Some("dead"))] {
        let app = App::start(sfn).await;
        let id = app.in_review(token).await;
        app.decide(id, &reject()).await.unwrap();
        let (name, input) = app.take_log().pop().unwrap();
        assert_eq!((name, &input["skipChecks"]), (format!("{id}-2"), &json!(true)));
        assert_eq!(app.attempt(id).await, 2);
        app.command("QueueForReview", json!({ "submissionId": id, "attempt": 2 })).await.unwrap();
        assert_eq!(app.take_log(), answer(json!({ "decision": "reject", "reason": "off topic" })));
    }
}

#[tokio::test]
async fn returning_to_the_queue_forgets_the_decision() {
    let app = App::start(Sfn::Works).await;
    let id = app.in_review(Some("token")).await;
    app.decide(id, &Decision::Approve).await.unwrap();
    app.take_log();
    assert_eq!(app.reply("ReturnToQueue", id).await, answer(json!({ "changed": true })));
    assert!(app.templates.decide(id, &reject()).await.unwrap().is_some());
}

#[tokio::test]
async fn a_decision_that_is_never_carried_out_can_be_replaced() {
    let app = App::start(Sfn::Works).await;
    let id = app.in_review(Some("token")).await;
    app.decide(id, &Decision::Approve).await.unwrap();
    sqlx::query("UPDATE templates SET decided_at = now() - interval '1 hour'").execute(&app.pool).await.unwrap();
    assert!(app.templates.decide(id, &reject()).await.unwrap().is_some());
}

#[tokio::test]
async fn publishing_fails_on_purpose_at_the_configured_rate() {
    let settings = json!({ "publish_failure_rate": 1.0 });
    let agent = axum::Router::new().route("/game-settings", get(move || async move { Json(settings) }));
    let settings = Settings::new(reqwest::Client::new(), Some(testkit::spawn(agent).await));
    let app = App::with(Sfn::Works, settings, &[]).await;
    let id = app.in_review(None).await;
    assert_eq!(app.reply("MarkPublished", id).await, answer(json!("InjectedFailure")));
    assert_eq!(app.status(id).await, "in_review");
}

#[tokio::test]
async fn tasks_that_no_longer_wait_are_ignored_but_other_errors_are_not() {
    for (sfn, succeeds) in [(Sfn::Gone, true), (Sfn::Fails, false)] {
        let app = App::start(sfn).await;
        let id = app.submit("Cloud").await;
        let result = app.command("DuplicateCheck", json!({ "submissionId": id })).await;
        assert_eq!(result.is_ok(), succeeds);
    }
}

#[tokio::test]
async fn results_are_recorded_once() {
    let app = App::start(Sfn::Works).await;
    let result = json!({
        "gameId": Uuid::new_v4(), "hostId": "h", "templateId": null, "title": "Cloud", "playerCount": 1,
        "questions": [{ "text": "?", "answers": 1, "correct": 1 }],
    });
    let body = json!({ "command": "RecordResult", "payload": result }).to_string();
    for _ in 0..2 {
        app.consumer.handle(&body).await.unwrap();
    }
    assert_eq!(app.consumer.results.list("h").await.unwrap().len(), 1);
}

#[tokio::test]
async fn only_handled_messages_are_deleted() {
    let receive = mock!(aws_sdk_sqs::Client::receive_message).then_output(|| {
        let message =
            |receipt: &str, body: Value| Message::builder().receipt_handle(receipt).body(body.to_string()).build();
        ReceiveMessageOutput::builder()
            .messages(message("poison", json!({ "command": "Explode", "payload": {} })))
            .messages(message(
                "no token",
                json!({ "command": "MarkPublished", "payload": { "submissionId": Uuid::nil() } }),
            ))
            .messages(message("good", json!({ "command": "Sweep", "payload": {} })))
            .build()
    });
    let delete = mock!(aws_sdk_sqs::Client::delete_message)
        .match_requests(|request| request.receipt_handle() == Some("good"))
        .then_output(|| DeleteMessageOutput::builder().build());
    let app = App::with(Sfn::Works, Settings::defaults(), &[&receive, &delete]).await;
    app.consumer.poll().await.unwrap();
    assert_eq!(delete.num_calls(), 1);
}

#[tokio::test]
async fn the_consumer_stops_after_its_current_messages() {
    let receive = mock!(aws_sdk_sqs::Client::receive_message).then_output(|| {
        let message = Message::builder().receipt_handle("r").body(r#"{"command":"Sweep","payload":{}}"#);
        ReceiveMessageOutput::builder().messages(message.build()).build()
    });
    let (stop, stopped) = tokio::sync::watch::channel(false);
    let delete = mock!(aws_sdk_sqs::Client::delete_message)
        .match_requests(move |_| {
            stop.send_replace(true);
            true
        })
        .then_output(|| DeleteMessageOutput::builder().build());
    let app = App::with(Sfn::Works, Settings::defaults(), &[&receive, &delete]).await;
    app.consumer.run(stopped).await;
    assert_eq!((receive.num_calls(), delete.num_calls()), (1, 1));
}

#[tokio::test]
async fn reviews_over_http_use_the_workflow() {
    for (sfn, expected) in [
        (Sfn::Works, [StatusCode::NO_CONTENT, StatusCode::NO_CONTENT]),
        (Sfn::Fails, [StatusCode::SERVICE_UNAVAILABLE, StatusCode::SERVICE_UNAVAILABLE]),
    ] {
        let app = App::start(sfn).await;
        let id = app.submit("Cloud").await;
        app.templates.queue_for_review(id, Some(ReviewTask { attempt: 1, token: "token" })).await.unwrap();
        let http = reqwest::Client::new();
        let issuer = Issuer::start().await;
        let url = testkit::spawn(router(AppState {
            quizzes: Quizzes::new(app.pool.clone()),
            templates: app.templates.clone(),
            results: Results::new(app.pool.clone()),
            hosts: Hosts::new(http.clone(), Settings::defaults(), String::new()),
            verifier: TokenVerifier::new(http.clone(), issuer.url.clone(), issuer.jwks_url(), CLIENT_ID.into()),
            workflow: Workflow::Aws(app.consumer.publishing.clone()),
        }))
        .await;
        let admin = issuer.token("admin", &["admin"]);
        let post = async |path: String, body: Value| {
            let request = http.post(format!("{url}{path}")).bearer_auth(&admin).json(&body);
            request.send().await.unwrap().status()
        };
        for status in expected {
            assert_eq!(post(format!("/moderation/{id}"), json!({ "decision": "approve" })).await, status);
        }
        assert_eq!(app.status(id).await, "in_review");
        assert_eq!(
            post("/results".into(), json!({})).await,
            StatusCode::METHOD_NOT_ALLOWED,
            "hosts cannot add results"
        );
    }
}
