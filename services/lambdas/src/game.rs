//! Scores and statistics of live games.

use anyhow::Context;
use game::store::Store;
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Round {
    pub game_id: String,
    pub question_index: u32,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GameFinished {
    pub game_id: String,
}

pub async fn score_round(store: &Store, round: Round) -> anyhow::Result<Value> {
    let game = store.game(&round.game_id).await?.context("game is missing")?;
    store.score_question(&game, round.question_index).await?;
    Ok(json!({}))
}

/// Sends the result of a finished game to `library`, which counts each game once.
pub async fn record_result(
    store: &Store,
    queue: &aws_sdk_sqs::Client,
    queue_url: &str,
    event: GameFinished,
) -> anyhow::Result<()> {
    let Some(result) = store.result(&event.game_id).await? else {
        tracing::warn!(game = event.game_id, "there is no finished game with this ID");
        return Ok(());
    };
    let body = json!({ "command": "RecordResult", "payload": result });
    queue.send_message().queue_url(queue_url).message_body(body.to_string()).send().await?;
    Ok(())
}
