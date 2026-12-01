use common::server::env;
use lambdas::Event;
use lambdas::game::record_result;

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    let aws = lambdas::init().await;
    let store = lambdas::game_store(&aws)?;
    let queue = aws_sdk_sqs::Client::new(&aws);
    let queue_url = env("LIBRARY_QUEUE_URL")?;
    lambdas::run(async |event: Event<_>| record_result(&store, &queue, &queue_url, event.detail).await).await
}
