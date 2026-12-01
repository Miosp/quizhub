//! Who drives a game through its phases: the Step Functions workflow on AWS, or a local task.

use anyhow::ensure;
use aws_sdk_eventbridge::types::PutEventsRequestEntry;
use serde_json::json;

use crate::domain::Game;
use crate::local_loop;
use crate::store::Store;

const EVENT_SOURCE: &str = "quizhub.game";
const GAME_STARTED: &str = "GameStarted";

#[derive(Debug, Clone)]
pub enum Workflow {
    Aws { events: aws_sdk_eventbridge::Client, bus: String },
    Local,
}

impl Workflow {
    /// Starts preparing capacity for a game that is still in the lobby.
    pub async fn prepare(&self, game: &Game) -> anyhow::Result<()> {
        let Self::Aws { events, bus } = self else {
            return Ok(());
        };
        let detail = json!({
            "gameId": game.id,
            "questionCount": game.question_count,
            "answerWindowMs": game.answer_window_ms,
            "revealMs": game.reveal_ms,
        });
        let entry = PutEventsRequestEntry::builder()
            .event_bus_name(bus)
            .source(EVENT_SOURCE)
            .detail_type(GAME_STARTED)
            .detail(detail.to_string())
            .build();
        let output = events.put_events().entries(entry).send().await?;
        ensure!(output.failed_entry_count() == 0, "EventBridge rejected {GAME_STARTED}: {:?}", output.entries());
        Ok(())
    }

    /// Runs the rounds. On AWS the workflow notices the `startRequested` flag set by the store.
    pub fn start(&self, store: &Store, game: &Game) {
        if matches!(self, Self::Local) {
            tokio::spawn(local_loop::run(store.clone(), game.clone()));
        }
    }
}
