//! Transaction conflicts, which DynamoDB Local never reports.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use aws_sdk_dynamodb::Client;
use aws_sdk_dynamodb::operation::get_item::GetItemOutput;
use aws_sdk_dynamodb::operation::query::QueryOutput;
use aws_sdk_dynamodb::operation::transact_write_items::{TransactWriteItemsError, TransactWriteItemsOutput};
use aws_sdk_dynamodb::operation::update_item::{UpdateItemError, UpdateItemOutput};
use aws_sdk_dynamodb::types::error::{
    ConditionalCheckFailedException, TransactionCanceledException, TransactionConflictException,
};
use aws_sdk_dynamodb::types::{AttributeValue, CancellationReason};
use aws_smithy_mocks::{Rule, RuleMode, mock, mock_client};
use common::settings::Resilience;
use game::domain::Player;
use game::store::{JoinOutcome, Store};

fn store(rule: &Rule) -> Store {
    let client = mock_client!(aws_sdk_dynamodb, RuleMode::MatchAny, &[rule]);
    Store::new(client, "game".into())
}

fn budget() -> Duration {
    Resilience::default().join_retry_budget()
}

fn player() -> Player {
    Player { session_id: "s".into(), nickname: "Ala".into(), score: 0, scored_questions: 0 }
}

fn cancelled(reasons: [&str; 2]) -> TransactWriteItemsError {
    let reason = |code: &str| CancellationReason::builder().code(code).build();
    let exception = TransactionCanceledException::builder().set_cancellation_reasons(Some(reasons.map(reason).into()));
    TransactWriteItemsError::TransactionCanceledException(exception.build())
}

fn conflict() -> UpdateItemError {
    UpdateItemError::TransactionConflictException(TransactionConflictException::builder().build())
}

#[tokio::test]
async fn joining_retries_conflicts() {
    let rule = mock!(Client::transact_write_items)
        .sequence()
        .error(|| cancelled(["None", "TransactionConflict"]))
        .times(3)
        .output(|| TransactWriteItemsOutput::builder().build())
        .build();
    assert_eq!(store(&rule).join("g", &player(), budget()).await.unwrap(), JoinOutcome::Joined(player()));
    assert_eq!(rule.num_calls(), 4);
}

#[tokio::test]
async fn joining_gives_up_before_callers_time_out() {
    let rule = mock!(Client::transact_write_items).then_error(|| cancelled(["TransactionConflict", "None"]));
    let started = Instant::now();
    assert_eq!(store(&rule).join("g", &player(), budget()).await.unwrap(), JoinOutcome::Busy);
    assert!(started.elapsed() < Resilience::default().upstream_timeout());
}

#[tokio::test]
async fn a_full_game_is_not_retried() {
    let rule = mock!(Client::transact_write_items).then_error(|| cancelled(["None", "ConditionalCheckFailed"]));
    assert_eq!(store(&rule).join("g", &player(), budget()).await.unwrap(), JoinOutcome::Rejected);
    assert_eq!(rule.num_calls(), 1);
}

#[tokio::test]
async fn game_updates_retry_conflicts_with_joins() {
    let rule = mock!(Client::update_item)
        .sequence()
        .error(conflict)
        .times(2)
        .output(|| UpdateItemOutput::builder().build())
        .build();
    assert!(store(&rule).mark_prepared("g").await.unwrap());
    assert_eq!(rule.num_calls(), 3);
}

#[tokio::test]
async fn updates_fail_once_the_retry_budget_is_spent() {
    let rule = mock!(Client::update_item).then_error(conflict);
    assert!(store(&rule).mark_prepared("g").await.is_err());
    assert!(rule.num_calls() > 1);
}

#[tokio::test]
async fn a_foreign_write_is_not_mistaken_for_an_own_retry() {
    let rule = mock!(Client::update_item).then_error(|| {
        let item = HashMap::from([("lastWrite".to_owned(), AttributeValue::S("someone else".into()))]);
        let failure = ConditionalCheckFailedException::builder().set_item(Some(item)).build();
        UpdateItemError::ConditionalCheckFailedException(failure)
    });
    assert!(store(&rule).request_start("g").await.unwrap().is_none());
}

#[tokio::test]
async fn scoring_retries_conflicts_with_joins() {
    let item = |value: serde_json::Value| -> HashMap<String, AttributeValue> { serde_dynamo::to_item(value).unwrap() };
    let question = item(serde_json::json!({ "text": "?", "options": ["a", "b"], "correctOption": 1 }));
    let answer = item(serde_json::json!({ "sessionId": "s", "option": 1, "answeredAt": 1, "openedAt": 1 }));
    let get =
        mock!(Client::get_item).then_output(move || GetItemOutput::builder().set_item(Some(question.clone())).build());
    let query = mock!(Client::query).then_output(move || QueryOutput::builder().items(answer.clone()).build());
    let update = mock!(Client::update_item)
        .sequence()
        .error(conflict)
        .times(2)
        .output(|| UpdateItemOutput::builder().build())
        .build();
    let client = mock_client!(aws_sdk_dynamodb, RuleMode::MatchAny, &[&get, &query, &update]);
    let game = serde_json::json!({
        "id": "g", "pin": "1", "hostId": "h", "quizId": "q", "title": "t", "maxPlayers": 1, "playerCount": 1,
        "questionCount": 1, "answerWindowMs": 1000, "revealMs": 0, "doublePoints": false, "phase": "open",
        "questionIndex": 0,
    });
    let game = serde_json::from_value(game).unwrap();
    Store::new(client, "game".into()).score_question(&game, 0).await.unwrap();
    assert_eq!(update.num_calls(), 3);
}
