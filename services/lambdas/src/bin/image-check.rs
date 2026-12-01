use common::server::env;
use lambdas::moderation::{Images, check_images};

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    let aws = lambdas::init().await;
    let (s3, rekognition) = (aws_sdk_s3::Client::new(&aws), aws_sdk_rekognition::Client::new(&aws));
    let bucket = env("MEDIA_BUCKET")?;
    lambdas::run(async |input: Images| check_images(&s3, &rekognition, &bucket, &input.image_keys).await).await
}
