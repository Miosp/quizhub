use common::server::init_logging;
use lambdas::moderation::{Texts, check_texts};

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    init_logging();
    lambdas::run(async |input: Texts| Ok(check_texts(&input.texts))).await
}
