use common::auth::TokenVerifier;
use common::server::{env, init_logging, serve};
use common::settings::Settings;
use common::task::TaskIdentity;
use common::task_token::TaskTokens;
use game::api::{AppState, router};
use game::store::Store;
use game::upstream::Upstream;
use game::workflow::Workflow;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    init_logging();
    let http = reqwest::Client::new();
    let aws = aws_config::load_from_env().await;
    let settings = Settings::new(http.clone(), std::env::var("APPCONFIG_URL").ok());
    let upstream = Upstream::new(http.clone(), settings.clone(), env("LIBRARY_URL")?, env("HOSTS_URL")?);
    // Without an event bus the service drives games itself (local development).
    let workflow = match std::env::var("EVENT_BUS_NAME") {
        Ok(bus) => Workflow::Aws {
            events: aws_sdk_eventbridge::Client::new(&aws),
            bus,
            tasks: TaskTokens::new(aws_sdk_sfn::Client::new(&aws)),
        },
        Err(_) => Workflow::Local { upstream: upstream.clone() },
    };
    let state = AppState {
        store: Store::new(aws_sdk_dynamodb::Client::new(&aws), env("GAME_TABLE")?),
        verifier: TokenVerifier::new(http.clone(), env("OIDC_ISSUER")?, env("OIDC_JWKS_URL")?, env("OIDC_CLIENT_ID")?),
        settings,
        upstream,
        workflow,
    };
    let identity = TaskIdentity::detect(&http).await;
    serve(router(state), &identity).await
}
