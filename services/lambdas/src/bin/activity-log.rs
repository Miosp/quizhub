use common::server::env;
use lambdas::activity::log;

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    let aws = lambdas::init().await;
    let client = aws_sdk_dynamodb::Client::new(&aws);
    let table = env("ACTIVITY_TABLE")?;
    lambdas::run(async |activity| log(&client, &table, activity).await).await
}
