//! Local replacement for the Step Functions game loop. Uses the same store operations.

use std::time::Duration;

use anyhow::{Context, ensure};

use crate::domain::{Game, Phase, now_ms};
use crate::store::Store;
use crate::upstream::Upstream;

const POLL_INTERVAL: Duration = Duration::from_millis(200);
/// Lets answers accepted just before the deadline reach the table before scoring.
const SCORING_GRACE: Duration = Duration::from_millis(500);

pub async fn run(store: Store, game: Game, upstream: Upstream, host_token: String) {
    if let Err(error) = play(&store, &game).await {
        tracing::error!(game = game.id, error = format!("{error:#}"), "game loop failed");
        if let Err(error) = store.end(&game.id, Phase::Aborted).await {
            tracing::error!(game = game.id, error = format!("{error:#}"), "aborting failed");
        }
        return;
    }
    if let Err(error) = record(&store, &game.id, &upstream, &host_token).await {
        tracing::error!(game = game.id, error = format!("{error:#}"), "recording the result failed");
    }
}

async fn record(store: &Store, game_id: &str, upstream: &Upstream, host_token: &str) -> anyhow::Result<()> {
    let result = store.result(game_id).await?.context("the game has no result")?;
    upstream.record_result(&result, host_token).await
}

pub async fn play(store: &Store, game: &Game) -> anyhow::Result<()> {
    for index in 0..game.question_count {
        ensure!(store.open_question(game, index).await?, "question {index} could not be opened");
        wait_for_phase_end(store, &game.id).await?;
        tokio::time::sleep(SCORING_GRACE).await;
        // Scored first, so that players see their new score together with the answer.
        store.score_question(game, index).await?;
        ensure!(store.close_question(game, index).await?, "question {index} could not be closed");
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
