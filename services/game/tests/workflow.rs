//! Task tokens of the game workflow. Needs DynamoDB Local: `docker compose up -d --wait`.

use aws_sdk_sfn::error::ErrorMetadata;
use aws_sdk_sfn::operation::send_task_success::{SendTaskSuccessError, SendTaskSuccessOutput};
use aws_sdk_sfn::types::error::TaskTimedOut;
use aws_smithy_mocks::{Rule, RuleMode, mock, mock_client};
use aws_smithy_runtime_api::http::Response as HttpResponse;
use aws_smithy_types::body::SdkBody;
use common::auth::TokenVerifier;
use common::settings::Settings;
use common::task_token::TaskTokens;
use game::api::{AppState, router};
use game::domain::{Game, Phase, Question};
use game::store::Store;
use game::upstream::Upstream;
use game::workflow::Workflow;
use reqwest::StatusCode;
use serde_json::{Value, json};
use testkit::{CLIENT_ID, Issuer, spawn};
use uuid::Uuid;

struct App {
    issuer: Issuer,
    url: String,
    store: Store,
    game: Game,
    dynamodb: aws_sdk_dynamodb::Client,
    table: String,
}

impl App {
    /// A prepared game whose workflow tokens are answered by `rule`.
    async fn start(rule: &Rule) -> Self {
        let (dynamodb, table) = testkit::game_table().await;
        let store = Store::new(dynamodb.clone(), table.clone());
        let question =
            Question { text: "?".into(), image_key: None, options: vec!["a".into(), "b".into()], correct_option: 0 };
        let mut game = Game {
            id: Uuid::new_v4().to_string(),
            pin: String::new(),
            host_id: "host".into(),
            quiz_id: "quiz".into(),
            source_template_id: None,
            title: "Quiz".into(),
            max_players: 10,
            player_count: 0,
            question_count: 1,
            answer_window_ms: 60_000,
            reveal_ms: 60_000,
            double_points: false,
            phase: Phase::Lobby,
            question_index: 0,
            phase_started_at: 0,
            phase_ends_at: 0,
            prepared: false,
            start_requested: false,
        };
        store.create(&mut game, &[question]).await.unwrap();
        assert!(store.mark_prepared(&game.id).await.unwrap());

        let http = reqwest::Client::new();
        let issuer = Issuer::start().await;
        let sfn = mock_client!(aws_sdk_sfn, RuleMode::MatchAny, &[rule]);
        let url = spawn(router(AppState {
            store: store.clone(),
            verifier: TokenVerifier::new(http.clone(), issuer.url.clone(), issuer.jwks_url(), CLIENT_ID.into()),
            settings: Settings::defaults(),
            upstream: Upstream::new(http, Settings::defaults(), String::new(), String::new()),
            workflow: Workflow::Aws {
                events: mock_client!(aws_sdk_eventbridge, RuleMode::MatchAny, &[]),
                bus: "bus".into(),
                tasks: TaskTokens::new(sfn),
            },
        }))
        .await;
        Self { issuer, url, store, game, dynamodb, table }
    }

    /// Writes an attribute of the game item, as the workflow does.
    async fn set(&self, attribute: &str, value: &str) {
        use aws_sdk_dynamodb::types::AttributeValue::S;
        let request = self.dynamodb.update_item().table_name(&self.table);
        request
            .key("pk", S(format!("GAME#{}", self.game.id)))
            .key("sk", S("META".into()))
            .update_expression("SET #name = :value")
            .expression_attribute_names("#name", attribute)
            .expression_attribute_values(":value", S(value.into()))
            .send()
            .await
            .unwrap();
    }

    async fn host_view(&self) -> Value {
        let request = reqwest::Client::new().get(format!("{}/games/{}", self.url, self.game.id));
        request.bearer_auth(self.issuer.token("host", &[])).send().await.unwrap().json().await.unwrap()
    }

    async fn post(&self, action: &str, body: Value) -> StatusCode {
        let request = reqwest::Client::new().post(format!("{}/games/{}/{action}", self.url, self.game.id));
        request.bearer_auth(self.issuer.token("host", &[])).json(&body).send().await.unwrap().status()
    }
}

fn expect(token: &'static str) -> Rule {
    mock!(aws_sdk_sfn::Client::send_task_success)
        .match_requests(move |request| request.task_token() == Some(token) && request.output() == Some("{}"))
        .then_output(|| SendTaskSuccessOutput::builder().build())
}

#[tokio::test]
async fn starting_resumes_a_waiting_workflow() {
    let rule = expect("start-token");
    let app = App::start(&rule).await;
    app.set("startToken", "start-token").await;
    assert_eq!(app.post("start", Value::Null).await, StatusCode::ACCEPTED);
    assert_eq!(rule.num_calls(), 1);
}

#[tokio::test]
async fn starting_before_the_workflow_waits_only_sets_the_flag() {
    let rule = expect("never");
    let app = App::start(&rule).await;
    assert_eq!(app.host_view().await["startRequested"], false);
    for _ in 0..2 {
        assert_eq!(app.post("start", Value::Null).await, StatusCode::ACCEPTED);
        assert_eq!(app.host_view().await["startRequested"], true);
    }
    assert_eq!(rule.num_calls(), 0);
}

#[tokio::test]
async fn a_start_whose_token_was_not_sent_can_be_repeated_until_the_game_runs() {
    let rule = mock!(aws_sdk_sfn::Client::send_task_success)
        .sequence()
        .error(|| SendTaskSuccessError::unhandled("broken"))
        .output(|| SendTaskSuccessOutput::builder().build())
        .build();
    let app = App::start(&rule).await;
    app.set("startToken", "start-token").await;
    assert_eq!(app.post("start", Value::Null).await, StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(app.post("start", Value::Null).await, StatusCode::ACCEPTED);
    assert!(app.store.open_question(&app.game, 0).await.unwrap());
    assert_eq!(app.post("start", Value::Null).await, StatusCode::CONFLICT);
    assert_eq!(rule.num_calls(), 2);
}

#[tokio::test]
async fn skipping_ends_the_wait_of_the_current_phase_only() {
    let rule = expect("phase-token");
    let app = App::start(&rule).await;
    assert!(app.store.open_question(&app.game, 0).await.unwrap());
    app.set("phaseToken", "phase-token").await;
    let skip = |phase: &str| app.post("skip", json!({ "phase": phase, "questionIndex": 0 }));
    assert_eq!(skip("closed").await, StatusCode::CONFLICT);
    assert_eq!(rule.num_calls(), 0);
    assert_eq!(skip("open").await, StatusCode::ACCEPTED);
    assert_eq!(rule.num_calls(), 1);
    let next = json!({ "phase": "open", "questionIndex": 1 });
    assert_eq!(app.post("skip", next).await, StatusCode::CONFLICT);
    assert!(app.store.close_question(&app.game, 0).await.unwrap());
    assert_eq!(skip("open").await, StatusCode::CONFLICT);
    assert_eq!(rule.num_calls(), 1);
}

#[tokio::test]
async fn tokens_of_waits_that_are_over_are_ignored() {
    for error in ["TaskTimedOut", "InvalidToken", "TaskDoesNotExist"] {
        let rule = mock!(aws_sdk_sfn::Client::send_task_success).then_http_response(move || {
            let body = format!(r#"{{"__type":"com.amazonaws.swf.service.v2.model#{error}"}}"#);
            HttpResponse::new(400.try_into().unwrap(), SdkBody::from(body))
        });
        let app = App::start(&rule).await;
        app.set("startToken", "old").await;
        assert_eq!(app.post("start", Value::Null).await, StatusCode::ACCEPTED);
        assert_eq!(rule.num_calls(), 1);
    }
}

#[tokio::test]
async fn a_skip_whose_token_was_not_sent_can_be_repeated() {
    let gone =
        || SendTaskSuccessError::TaskTimedOut(TaskTimedOut::builder().meta(code("TaskTimedOut")).message("").build());
    let rule = mock!(aws_sdk_sfn::Client::send_task_success)
        .sequence()
        .error(|| SendTaskSuccessError::unhandled("broken"))
        .output(|| SendTaskSuccessOutput::builder().build())
        .error(gone)
        .build();
    let app = App::start(&rule).await;
    assert!(app.store.open_question(&app.game, 0).await.unwrap());
    app.set("phaseToken", "phase-token").await;
    let skip = || app.post("skip", json!({ "phase": "open", "questionIndex": 0 }));
    assert_eq!(skip().await, StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(skip().await, StatusCode::ACCEPTED);
    assert_eq!(skip().await, StatusCode::CONFLICT, "the wait is over");
    assert_eq!(rule.num_calls(), 3);
}

fn code(code: &str) -> ErrorMetadata {
    ErrorMetadata::builder().code(code).build()
}
