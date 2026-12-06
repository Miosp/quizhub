use lambdas::aurora::{Request, on_event};

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    lambdas::init().await;
    lambdas::run(async |request: Request| on_event(&request)).await
}
