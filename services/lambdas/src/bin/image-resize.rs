use common::server::env;
use lambdas::Event;
use lambdas::image::resize_upload;

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    let aws = lambdas::init().await;
    let s3 = aws_sdk_s3::Client::new(&aws);
    let bucket = env("MEDIA_BUCKET")?;
    lambdas::run(async |event: Event<_>| resize_upload(&s3, &bucket, event.detail).await).await
}
