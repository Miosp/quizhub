//! DynamoDB access. One table, one partition per game:
//!
//! | pk           | sk                      | item         |
//! |--------------|-------------------------|--------------|
//! | `GAME#<id>`  | `META`                  | [`Game`]     |
//! | `GAME#<id>`  | `QUESTION#<n>`          | [`Question`] |
//! | `GAME#<id>`  | `PLAYER#<session>`      | [`Player`]   |
//! | `GAME#<id>`  | `ANSWER#<n>#<session>`  | [`Answer`]   |
//! | `PIN#<pin>`  | `PIN`                   | game ID      |

use std::collections::HashMap;
use std::time::{Duration, Instant};

use anyhow::{Context, anyhow};
use aws_sdk_dynamodb::Client;
use aws_sdk_dynamodb::error::ProvideErrorMetadata;
use aws_sdk_dynamodb::operation::put_item::PutItemError;
use aws_sdk_dynamodb::operation::transact_write_items::TransactWriteItemsError;
use aws_sdk_dynamodb::operation::update_item::UpdateItemError;
use aws_sdk_dynamodb::types::{
    AttributeValue, CancellationReason, Put, ReturnValue, ReturnValuesOnConditionCheckFailure, Select,
    TransactWriteItem, Update,
};
use common::results::{NewResult, QuestionResult};
use futures::{StreamExt, TryStreamExt, stream};
use rand::RngExt;
use serde::Serialize;
use serde::de::DeserializeOwned;
use uuid::Uuid;

use crate::domain::{Answer, Game, Phase, Player, Question, now_ms};

const META: &str = "META";
const QUESTION_PREFIX: &str = "QUESTION#";
const START_TOKEN: &str = "startToken";
const PHASE_TOKEN: &str = "phaseToken";
const PIN: &str = "PIN";
const ITEM_LIFETIME_SECONDS: u64 = 24 * 3600;
const PIN_RANGE: std::ops::Range<u32> = 100_000..1_000_000;
const CREATE_ATTEMPTS: u32 = 5;
const SCORING_CONCURRENCY: usize = 32;
const RESULT_CONCURRENCY: usize = 8;

/// Keeps retried game updates within the default upstream timeout of `Resilience`.
const RETRY_BUDGET: Duration = Duration::from_millis(1500);
const BACKOFF_BASE_MS: u64 = 10;
const BACKOFF_MAX_MS: u64 = 400;

const CONDITION_FAILED: &str = "ConditionalCheckFailed";
const CONDITION_FAILED_ERROR: &str = "ConditionalCheckFailedException";
const RETRYABLE_REASONS: [&str; 3] = ["TransactionConflict", "ThrottlingError", "ProvisionedThroughputExceeded"];
const RETRYABLE_ERRORS: [&str; 4] = [
    "TransactionInProgressException",
    "ThrottlingException",
    "ProvisionedThroughputExceededException",
    "RequestLimitExceeded",
];

type Item = HashMap<String, AttributeValue>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum JoinOutcome {
    Joined(Player),
    AlreadyJoined(Player),
    /// Game is full, missing or no longer in the lobby.
    Rejected,
    /// Too much contention; the player may retry.
    Busy,
}

/// Token of the workflow task that a game is waiting in, if there is one. Not `Debug`: whoever knows it can
/// answer the task.
#[derive(Clone)]
pub struct WaitToken(pub Option<String>);

impl WaitToken {
    fn read(game: &Item, attribute: &str) -> Self {
        Self(game.get(attribute).and_then(|value| value.as_s().ok()).cloned())
    }
}

#[derive(Debug, Clone)]
pub struct Store {
    client: Client,
    table: String,
}

impl Store {
    pub fn new(client: Client, table: String) -> Self {
        Self { client, table }
    }

    pub async fn ping(&self) -> anyhow::Result<()> {
        self.client.describe_table().table_name(&self.table).send().await?;
        Ok(())
    }

    /// Stores a game and its questions under a free PIN, which is written back into `game`.
    pub async fn create(&self, game: &mut Game, questions: &[Question]) -> anyhow::Result<()> {
        for _ in 0..CREATE_ATTEMPTS {
            game.pin = rand::rng().random_range(PIN_RANGE).to_string();
            if self.try_create(game, questions).await? {
                return Ok(());
            }
        }
        Err(anyhow!("no free game PIN after {CREATE_ATTEMPTS} attempts"))
    }

    async fn try_create(&self, game: &Game, questions: &[Question]) -> anyhow::Result<bool> {
        let ttl = now_ms() / 1000 + ITEM_LIFETIME_SECONDS;
        let pin_item = HashMap::from([
            ("pk".to_owned(), s(pin_key(&game.pin))),
            ("sk".to_owned(), s(PIN)),
            ("gameId".to_owned(), s(&game.id)),
            ("ttl".to_owned(), n(ttl)),
        ]);
        // TTL deletion is delayed by hours or days, so expired PINs are reused explicitly.
        let pin = Put::builder()
            .table_name(&self.table)
            .set_item(Some(pin_item))
            .condition_expression("attribute_not_exists(pk) OR #ttl < :now")
            .expression_attribute_names("#ttl", "ttl")
            .expression_attribute_values(":now", n(now_ms() / 1000))
            .build()?;
        let mut writes = vec![put_write(pin), put_write(self.put(game, &game.id, META, ttl)?)];
        for (index, question) in questions.iter().enumerate() {
            writes.push(put_write(self.put(question, &game.id, &question_key(index as u32), ttl)?));
        }
        match self.client.transact_write_items().set_transact_items(Some(writes)).send().await {
            Ok(_) => Ok(true),
            Err(error) => match cancellation_reasons(error.as_service_error()) {
                Some([pin, ..]) if pin.code() == Some(CONDITION_FAILED) => Ok(false),
                _ => Err(error).context("creating game"),
            },
        }
    }

    pub async fn game(&self, id: &str) -> anyhow::Result<Option<Game>> {
        self.get(game_key(id), META).await
    }

    pub async fn game_id_by_pin(&self, pin: &str) -> anyhow::Result<Option<String>> {
        let output =
            self.client.get_item().table_name(&self.table).set_key(Some(key(pin_key(pin), PIN))).send().await?;
        let Some(item) = output.item else { return Ok(None) };
        let expires = number(&item, "ttl").unwrap_or(0);
        if expires < now_ms() / 1000 {
            return Ok(None);
        }
        Ok(item.get("gameId").and_then(|value| value.as_s().ok()).cloned())
    }

    pub async fn question(&self, game_id: &str, index: u32) -> anyhow::Result<Option<Question>> {
        self.get(game_key(game_id), &question_key(index)).await
    }

    pub async fn player(&self, game_id: &str, session_id: &str) -> anyhow::Result<Option<Player>> {
        self.get(game_key(game_id), &player_key(session_id)).await
    }

    pub async fn answer(&self, game_id: &str, index: u32, session_id: &str) -> anyhow::Result<Option<Answer>> {
        self.get(game_key(game_id), &answer_key(index, session_id)).await
    }

    pub async fn players(&self, game_id: &str) -> anyhow::Result<Vec<Player>> {
        self.query(game_id, "PLAYER#").await
    }

    pub async fn answers(&self, game_id: &str, index: u32) -> anyhow::Result<Vec<Answer>> {
        self.query(game_id, &format!("ANSWER#{index:03}#")).await
    }

    /// Adds a player. One transaction keeps `playerCount <= maxPlayers` under any concurrency.
    /// Conflicts are retried within `retry_budget`, which must stay below the time limit of the proxy
    /// in front of this service, so that the caller gets `Busy` instead of a timeout.
    pub async fn join(&self, game_id: &str, player: &Player, retry_budget: Duration) -> anyhow::Result<JoinOutcome> {
        let mut backoff = Backoff::new(retry_budget);
        loop {
            let error = match self.try_join(game_id, player).await? {
                Ok(()) => return Ok(JoinOutcome::Joined(player.clone())),
                Err(error) => error,
            };
            if let Some([player_reason, game_reason]) = cancellation_reasons(error.as_service_error()) {
                if player_reason.code() == Some(CONDITION_FAILED) {
                    let item = player_reason.item.clone().context("existing player is missing from the error")?;
                    return Ok(JoinOutcome::AlreadyJoined(serde_dynamo::from_item(item)?));
                }
                if game_reason.code() == Some(CONDITION_FAILED) {
                    return Ok(JoinOutcome::Rejected);
                }
                let retryable = [player_reason, game_reason]
                    .iter()
                    .any(|reason| reason.code().is_some_and(|code| RETRYABLE_REASONS.contains(&code)));
                if !retryable {
                    return Err(error).context("joining game");
                }
            } else if !error.code().is_some_and(|code| RETRYABLE_ERRORS.contains(&code)) {
                return Err(error).context("joining game");
            }
            if !backoff.wait().await {
                return Ok(JoinOutcome::Busy);
            }
        }
    }

    async fn try_join(
        &self,
        game_id: &str,
        player: &Player,
    ) -> anyhow::Result<Result<(), aws_sdk_dynamodb::error::SdkError<TransactWriteItemsError>>> {
        let ttl = now_ms() / 1000 + ITEM_LIFETIME_SECONDS;
        let mut put = self.put(player, game_id, &player_key(&player.session_id), ttl)?;
        put.condition_expression = Some("attribute_not_exists(pk)".into());
        put.return_values_on_condition_check_failure = Some(ReturnValuesOnConditionCheckFailure::AllOld);
        let update = Update::builder()
            .table_name(&self.table)
            .set_key(Some(key(game_key(game_id), META)))
            .update_expression("SET playerCount = playerCount + :one")
            .condition_expression("attribute_exists(pk) AND phase = :lobby AND playerCount < maxPlayers")
            .expression_attribute_values(":one", n(1))
            .expression_attribute_values(":lobby", phase_value(Phase::Lobby)?)
            .build()?;
        let update = TransactWriteItem::builder().update(update).build();
        let request = self.client.transact_write_items().transact_items(put_write(put)).transact_items(update);
        Ok(request.send().await.map(|_| ()))
    }

    /// Stores the first answer of a player; returns false if there already was one.
    pub async fn submit_answer(&self, game_id: &str, index: u32, answer: &Answer) -> anyhow::Result<bool> {
        let ttl = now_ms() / 1000 + ITEM_LIFETIME_SECONDS;
        let put = self.put(answer, game_id, &answer_key(index, &answer.session_id), ttl)?;
        let request = self
            .client
            .put_item()
            .table_name(&self.table)
            .set_item(Some(put.item))
            .condition_expression("attribute_not_exists(pk)")
            .return_values_on_condition_check_failure(ReturnValuesOnConditionCheckFailure::AllOld);
        let error = match request.send().await {
            Ok(_) => return Ok(true),
            Err(error) => error,
        };
        match error.as_service_error() {
            // The stored answer is this one if the SDK repeated a write whose response was lost.
            Some(PutItemError::ConditionalCheckFailedException(failure)) => {
                let item = failure.item().cloned().context("existing answer is missing from the error")?;
                Ok(serde_dynamo::from_item::<_, Answer>(item)? == *answer)
            }
            _ => Err(error).context("storing answer"),
        }
    }

    /// Marks the game as prepared; returns false if it already was or has left the lobby.
    pub async fn mark_prepared(&self, game_id: &str) -> anyhow::Result<bool> {
        self.update_meta(
            game_id,
            "SET prepared = :true",
            "phase = :lobby AND prepared = :false",
            HashMap::from([
                (":true".to_owned(), AttributeValue::Bool(true)),
                (":false".to_owned(), AttributeValue::Bool(false)),
                (":lobby".to_owned(), phase_value(Phase::Lobby)?),
            ]),
        )
        .await
    }

    /// Records that the host wants to start; only the first call on a prepared game succeeds.
    pub async fn request_start(&self, game_id: &str) -> anyhow::Result<Option<WaitToken>> {
        let values = HashMap::from([
            (":true".to_owned(), AttributeValue::Bool(true)),
            (":lobby".to_owned(), phase_value(Phase::Lobby)?),
        ]);
        let condition = "phase = :lobby AND prepared = :true AND attribute_not_exists(startRequested)";
        let game = self.try_update_meta(game_id, "SET startRequested = :true", condition, values).await?;
        Ok(game.map(|game| WaitToken::read(&game, START_TOKEN)))
    }

    /// Token of a start that was requested but has not taken effect, so that it can be sent again.
    pub async fn pending_start(&self, game_id: &str) -> anyhow::Result<Option<WaitToken>> {
        let game = self.meta(game_id).await?;
        let pending = game.contains_key("startRequested") && game.get("phase") == Some(&phase_value(Phase::Lobby)?);
        Ok(pending.then(|| WaitToken::read(&game, START_TOKEN)))
    }

    /// Token of a phase that is over but has not been left, so that it can be sent again.
    pub async fn pending_skip(&self, game_id: &str, phase: Phase, question_index: u32) -> anyhow::Result<WaitToken> {
        let game = self.meta(game_id).await?;
        let current = game.get("phase") == Some(&phase_value(phase)?)
            && game.get("questionIndex") == Some(&n(question_index))
            && matches!(phase, Phase::Open | Phase::Closed);
        Ok(if current { WaitToken::read(&game, PHASE_TOKEN) } else { WaitToken(None) })
    }

    async fn meta(&self, game_id: &str) -> anyhow::Result<Item> {
        let request = self.client.get_item().table_name(&self.table).set_key(Some(key(game_key(game_id), META)));
        Ok(request.consistent_read(true).send().await?.item.unwrap_or_default())
    }

    /// Opens a question; returns false if the game is not ready for it.
    pub async fn open_question(&self, game: &Game, index: u32) -> anyhow::Result<bool> {
        let now = now_ms();
        let (condition, mut values) = if index == 0 {
            ("phase = :from", HashMap::from([(":from".to_owned(), phase_value(Phase::Lobby)?)]))
        } else {
            (
                "phase = :from AND questionIndex = :previous",
                HashMap::from([
                    (":from".to_owned(), phase_value(Phase::Closed)?),
                    (":previous".to_owned(), n(index - 1)),
                ]),
            )
        };
        values.extend([
            (":open".to_owned(), phase_value(Phase::Open)?),
            (":index".to_owned(), n(index)),
            (":now".to_owned(), n(now)),
            (":end".to_owned(), n(now + game.answer_window_ms)),
        ]);
        let update = "SET phase = :open, questionIndex = :index, phaseStartedAt = :now, phaseEndsAt = :end";
        self.update_meta(&game.id, update, condition, values).await
    }

    pub async fn close_question(&self, game: &Game, index: u32) -> anyhow::Result<bool> {
        let now = now_ms();
        let values = HashMap::from([
            (":closed".to_owned(), phase_value(Phase::Closed)?),
            (":open".to_owned(), phase_value(Phase::Open)?),
            (":index".to_owned(), n(index)),
            (":now".to_owned(), n(now)),
            (":end".to_owned(), n(now + game.reveal_ms)),
        ]);
        let update = "SET phase = :closed, phaseStartedAt = :now, phaseEndsAt = :end";
        self.update_meta(&game.id, update, "phase = :open AND questionIndex = :index", values).await
    }

    /// Ends the wait the host is looking at; a wait that is already over stays untouched.
    pub async fn skip_phase(
        &self,
        game_id: &str,
        phase: Phase,
        question_index: u32,
    ) -> anyhow::Result<Option<WaitToken>> {
        let values = HashMap::from([
            (":open".to_owned(), phase_value(Phase::Open)?),
            (":closed".to_owned(), phase_value(Phase::Closed)?),
            (":phase".to_owned(), phase_value(phase)?),
            (":index".to_owned(), n(question_index)),
            (":now".to_owned(), n(now_ms())),
        ]);
        let condition =
            "phase IN (:open, :closed) AND phase = :phase AND questionIndex = :index AND phaseEndsAt > :now";
        let game = self.try_update_meta(game_id, "SET phaseEndsAt = :now", condition, values).await?;
        Ok(game.map(|game| WaitToken::read(&game, PHASE_TOKEN)))
    }

    /// Moves a game to a final phase; returns false if it already was in one.
    pub async fn end(&self, game_id: &str, phase: Phase) -> anyhow::Result<bool> {
        let values = HashMap::from([
            (":phase".to_owned(), phase_value(phase)?),
            (":finished".to_owned(), phase_value(Phase::Finished)?),
            (":aborted".to_owned(), phase_value(Phase::Aborted)?),
        ]);
        self.update_meta(game_id, "SET phase = :phase", "NOT phase IN (:finished, :aborted)", values).await
    }

    /// Adds the points of one question to every player. Safe to repeat and to resume.
    pub async fn score_question(&self, game: &Game, index: u32) -> anyhow::Result<()> {
        let question = self.question(&game.id, index).await?.context("question is missing")?;
        let answers = self.answers(&game.id, index).await?;
        stream::iter(answers)
            .map(Ok)
            .try_for_each_concurrent(SCORING_CONCURRENCY, |answer| {
                let points = game.points(&question, &answer);
                async move { self.add_points(&game.id, &answer.session_id, index, points).await }
            })
            .await
    }

    async fn add_points(&self, game_id: &str, session_id: &str, index: u32, points: u64) -> anyhow::Result<()> {
        let request = self
            .client
            .update_item()
            .table_name(&self.table)
            .set_key(Some(key(game_key(game_id), &player_key(session_id))))
            .update_expression("SET score = score + :points, scoredQuestions = :next")
            .condition_expression("attribute_exists(pk) AND scoredQuestions < :next")
            .expression_attribute_values(":points", n(points))
            .expression_attribute_values(":next", n(index + 1));
        let mut backoff = Backoff::new(RETRY_BUDGET);
        loop {
            let error = match request.clone().send().await {
                Ok(_) => return Ok(()),
                Err(error) => error,
            };
            // A repeated join checks the same item.
            let conflict = matches!(error.as_service_error(), Some(UpdateItemError::TransactionConflictException(_)));
            if error.code() == Some(CONDITION_FAILED_ERROR) {
                return Ok(());
            }
            if !conflict || !backoff.wait().await {
                return Err(error).context("adding points");
            }
        }
    }

    /// Result of a finished game; `None` while it is not finished.
    pub async fn result(&self, game_id: &str) -> anyhow::Result<Option<NewResult>> {
        let Some(game) = self.game(game_id).await?.filter(|game| game.phase == Phase::Finished) else {
            return Ok(None);
        };
        let questions: Vec<Question> = self.query(game_id, QUESTION_PREFIX).await?;
        let questions = stream::iter(questions.into_iter().zip(0..))
            .map(|(question, index)| async move {
                let answers = self.answers(game_id, index).await?;
                let correct = answers.iter().filter(|answer| answer.option == question.correct_option).count();
                let (answers, correct) = (answers.len() as i64, correct as i64);
                anyhow::Ok(QuestionResult { text: question.text, answers, correct })
            })
            .buffered(RESULT_CONCURRENCY)
            .try_collect()
            .await?;
        Ok(Some(NewResult {
            game_id: game.id.parse().context("game ID is not a UUID")?,
            host_id: game.host_id,
            template_id: game.source_template_id.and_then(|id| id.parse().ok()),
            title: game.title,
            player_count: game.player_count as i32,
            questions,
        }))
    }

    /// Conditionally updates the game item; returns false if the condition does not hold.
    async fn update_meta(
        &self,
        game_id: &str,
        update: &str,
        condition: &str,
        values: HashMap<String, AttributeValue>,
    ) -> anyhow::Result<bool> {
        Ok(self.try_update_meta(game_id, update, condition, values).await?.is_some())
    }

    /// Conditionally updates the game item and returns it; `None` if the condition does not hold.
    async fn try_update_meta(
        &self,
        game_id: &str,
        update: &str,
        condition: &str,
        mut values: HashMap<String, AttributeValue>,
    ) -> anyhow::Result<Option<Item>> {
        let write_id = Uuid::new_v4().to_string();
        values.insert(":writeId".into(), s(&write_id));
        let request = self
            .client
            .update_item()
            .table_name(&self.table)
            .set_key(Some(key(game_key(game_id), META)))
            .update_expression(format!("{update}, lastWrite = :writeId"))
            .condition_expression(format!("attribute_exists(pk) AND ({condition})"))
            .set_expression_attribute_values(Some(values))
            .return_values(ReturnValue::AllNew)
            .return_values_on_condition_check_failure(ReturnValuesOnConditionCheckFailure::AllOld);
        let mut backoff = Backoff::new(RETRY_BUDGET);
        loop {
            let error = match request.clone().send().await {
                Ok(output) => return Ok(Some(output.attributes.unwrap_or_default())),
                Err(error) => error,
            };
            if let Some(UpdateItemError::ConditionalCheckFailedException(failure)) = error.as_service_error() {
                // The last write is this one if the SDK repeated a write whose response was lost.
                let item = failure.item().filter(|item| item.get("lastWrite") == Some(&s(&write_id)));
                return Ok(item.cloned());
            }
            // A join transaction is changing the same item. The SDK does not retry this by itself.
            let conflict = matches!(error.as_service_error(), Some(UpdateItemError::TransactionConflictException(_)));
            if !conflict || !backoff.wait().await {
                return Err(error).context("updating game");
            }
        }
    }

    async fn get<T: DeserializeOwned>(&self, pk: String, sk: &str) -> anyhow::Result<Option<T>> {
        let request = self.client.get_item().table_name(&self.table).set_key(Some(key(pk, sk)));
        let output = request.consistent_read(true).send().await?;
        Ok(output.item.map(serde_dynamo::from_item).transpose()?)
    }

    async fn query<T: DeserializeOwned>(&self, game_id: &str, prefix: &str) -> anyhow::Result<Vec<T>> {
        let items: Vec<Item> = self
            .client
            .query()
            .table_name(&self.table)
            .consistent_read(true)
            .select(Select::AllAttributes)
            .key_condition_expression("pk = :pk AND begins_with(sk, :prefix)")
            .expression_attribute_values(":pk", s(game_key(game_id)))
            .expression_attribute_values(":prefix", s(prefix))
            .into_paginator()
            .items()
            .send()
            .try_collect()
            .await?;
        Ok(serde_dynamo::from_items(items)?)
    }

    fn put<T: Serialize>(&self, value: &T, game_id: &str, sk: &str, ttl: u64) -> anyhow::Result<Put> {
        let mut item: Item = serde_dynamo::to_item(value)?;
        item.extend(key(game_key(game_id), sk));
        item.insert("ttl".into(), n(ttl));
        Ok(Put::builder().table_name(&self.table).set_item(Some(item)).build()?)
    }
}

/// Jittered exponential backoff that gives up once its budget is spent.
struct Backoff {
    deadline: Instant,
    attempt: u32,
}

impl Backoff {
    fn new(budget: Duration) -> Self {
        Self { deadline: Instant::now() + budget, attempt: 0 }
    }

    /// Returns false, without waiting, if another attempt would exceed the budget.
    async fn wait(&mut self) -> bool {
        let ceiling = (BACKOFF_BASE_MS << self.attempt.min(8)).min(BACKOFF_MAX_MS);
        let delay = Duration::from_millis(rand::rng().random_range(1..=ceiling));
        if Instant::now() + delay >= self.deadline {
            return false;
        }
        self.attempt += 1;
        tokio::time::sleep(delay).await;
        true
    }
}

fn cancellation_reasons(error: Option<&TransactWriteItemsError>) -> Option<&[CancellationReason]> {
    match error {
        Some(TransactWriteItemsError::TransactionCanceledException(error)) => Some(error.cancellation_reasons()),
        _ => None,
    }
}

fn put_write(put: Put) -> TransactWriteItem {
    TransactWriteItem::builder().put(put).build()
}

fn game_key(id: &str) -> String {
    format!("GAME#{id}")
}

fn pin_key(pin: &str) -> String {
    format!("PIN#{pin}")
}

fn question_key(index: u32) -> String {
    format!("{QUESTION_PREFIX}{index:03}")
}

fn player_key(session_id: &str) -> String {
    format!("PLAYER#{session_id}")
}

fn answer_key(index: u32, session_id: &str) -> String {
    format!("ANSWER#{index:03}#{session_id}")
}

fn key(pk: String, sk: &str) -> Item {
    HashMap::from([("pk".to_owned(), s(pk)), ("sk".to_owned(), s(sk))])
}

fn s(value: impl Into<String>) -> AttributeValue {
    AttributeValue::S(value.into())
}

fn n(value: impl ToString) -> AttributeValue {
    AttributeValue::N(value.to_string())
}

fn number(item: &Item, name: &str) -> Option<u64> {
    item.get(name)?.as_n().ok()?.parse().ok()
}

fn phase_value(phase: Phase) -> anyhow::Result<AttributeValue> {
    Ok(serde_dynamo::to_attribute_value(phase)?)
}
