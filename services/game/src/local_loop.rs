//! Local replacement for the Step Functions game loop. Uses the same store operations.

use std::time::Duration;

use anyhow::{Context, ensure};

use crate::domain::{Game, Phase, now_ms};
use crate::store::Store;

const POLL_INTERVAL: Duration = Duration::from_millis(200);
/// Lets answers accepted just before the deadline reach the table before scoring.
const SCORING_GRACE: Duration = Duration::from_millis(500);

pub async fn run(store: Store, game: Game) {
    if let Err(error) = play(&store, &game).await {
        tracing::error!(game = game.id, error = format!("{error:#}"), "game loop failed");
        if let Err(error) = store.end(&game.id, Phase::Aborted).await {
            tracing::error!(game = game.id, error = format!("{error:#}"), "aborting failed");
        }
    }
}

pub async fn play(store: &Store, game: &Game) -> anyhow::Result<()> {
    for index in 0..game.question_count {
        ensure!(store.open_question(game, index).await?, "question {index} could not be opened");
        wait_for_phase_end(store, &game.id).await?;
        tokio::time::sleep(SCORING_GRACE).await;
        ensure!(store.close_question(game, index).await?, "question {index} could not be closed");
        store.score_question(game, index).await?;
        wait_for_phase_end(store, &game.id).await?;
    }
    store.end(&game.id, Phase::Finished).await?;
    Ok(())
}

async fn wait_for_phase_end(store: &Store, game_id: &str) -> anyhow::Result<()> {
    loop {
        let game = store.game(game_id).await?.context("game is missing")?;
        if now_ms() >= game.phase_ends_at {
            return Ok(());
        }
        tokio::time::sleep(POLL_INTERVAL).await;
    }
}
