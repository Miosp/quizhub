use lambdas::Event;
use lambdas::restore::validate;

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    let aws = lambdas::init().await;
    let (dynamodb, backup) = (aws_sdk_dynamodb::Client::new(&aws), aws_sdk_backup::Client::new(&aws));
    lambdas::run(async |event: Event<_>| validate(&dynamodb, &backup, event.detail).await).await
}
