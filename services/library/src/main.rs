use common::auth::TokenVerifier;
use common::server::{env, init_logging, serve};
use common::task::TaskIdentity;
use library::api::{AppState, router};
use library::quizzes::Quizzes;
use library::results::Results;
use library::templates::Templates;
use library::upstream::Hosts;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    init_logging();
    let http = reqwest::Client::new();
    let aws = aws_config::load_from_env().await;
    let pool = common::db::connect(&aws).await?;
    let state = AppState {
        quizzes: Quizzes::new(pool.clone()),
        templates: Templates::new(pool.clone()),
        results: Results::new(pool),
        hosts: Hosts::new(http.clone(), env("HOSTS_URL")?),
        verifier: TokenVerifier::new(http.clone(), env("OIDC_ISSUER")?, env("OIDC_JWKS_URL")?, env("OIDC_CLIENT_ID")?),
    };
    let identity = TaskIdentity::detect(&http).await;
    serve(router(state), &identity).await
}
