use common::auth::TokenVerifier;
use common::server::{env, init_logging, serve};
use common::settings::Settings;
use common::task::TaskIdentity;
use hosts::api::{AppState, router};
use hosts::store::Store;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    init_logging();
    let http = reqwest::Client::new();
    let aws = aws_config::load_from_env().await;
    let state = AppState {
        store: Store::new(common::db::connect(&aws).await?),
        verifier: TokenVerifier::new(http.clone(), env("OIDC_ISSUER")?, env("OIDC_JWKS_URL")?, env("OIDC_CLIENT_ID")?),
        settings: Settings::new(http.clone(), std::env::var("APPCONFIG_URL").ok()),
    };
    let identity = TaskIdentity::detect(&http).await;
    serve(router(state), &identity).await
}
