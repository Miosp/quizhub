use lambdas::game::score_round;

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    let aws = lambdas::init().await;
    let store = lambdas::game_store(&aws)?;
    lambdas::run(async |round| score_round(&store, round).await).await
}
