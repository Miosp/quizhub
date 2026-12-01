use common::server::env;
use lambdas::media::copy_to_public;

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    let aws = lambdas::init().await;
    let s3 = aws_sdk_s3::Client::new(&aws);
    let bucket = env("MEDIA_BUCKET")?;
    lambdas::run(async |input| copy_to_public(&s3, &bucket, input).await).await
}
