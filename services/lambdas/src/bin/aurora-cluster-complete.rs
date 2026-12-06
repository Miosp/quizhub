use lambdas::aurora::{Request, is_complete};

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    let rds = aws_sdk_rds::Client::new(&lambdas::init().await);
    lambdas::run(async |request: Request| is_complete(&rds, request).await).await
}
