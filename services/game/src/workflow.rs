//! Who drives a game through its phases: the Step Functions workflow on AWS, or a local task.

use anyhow::ensure;
use aws_sdk_eventbridge::types::PutEventsRequestEntry;
use common::auth::Host;
use common::task_token::TaskTokens;
use serde_json::json;

use crate::domain::Game;
use crate::local_loop;
use crate::store::{Store, WaitToken};
use crate::upstream::Upstream;

const EVENT_SOURCE: &str = "quizhub.game";
const GAME_STARTED: &str = "GameStarted";

#[derive(Debug, Clone)]
pub enum Workflow {
    Aws {
        events: aws_sdk_eventbridge::Client,
        bus: String,
        tasks: TaskTokens,
    },
    /// Finished games are sent to `library`, which only accepts them when it runs locally as well.
    Local {
        upstream: Upstream,
    },
}

impl Workflow {
    /// Starts preparing capacity for a game that is still in the lobby.
    pub async fn prepare(&self, game: &Game) -> anyhow::Result<()> {
        let Self::Aws { events, bus, .. } = self else {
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

    /// Runs the rounds. A workflow that does not wait yet notices the `startRequested` flag instead.
    pub async fn start(&self, store: &Store, game: &Game, host: &Host, token: &WaitToken) -> anyhow::Result<()> {
        if let Self::Local { upstream } = self {
            tokio::spawn(local_loop::run(store.clone(), game.clone(), upstream.clone(), host.token.clone()));
        }
        self.resume(token).await?;
        Ok(())
    }

    /// Ends the current wait of the workflow; returns false if there was none.
    pub async fn resume(&self, token: &WaitToken) -> anyhow::Result<bool> {
        match (self, &token.0) {
            (Self::Aws { tasks, .. }, Some(token)) => tasks.succeed(token, &json!({})).await,
            _ => Ok(false),
        }
    }
}
