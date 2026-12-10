use common::auth::TokenVerifier;
use common::server::{env, init_logging, serve, stop_signal};
use common::settings::Settings;
use common::task::TaskIdentity;
use library::api::{AppState, router};
use library::commands::Consumer;
use library::quizzes::Quizzes;
use library::results::Results;
use library::templates::Templates;
use library::upstream::Hosts;
use library::workflow::{Publishing, Workflow};
use tokio::sync::watch;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    init_logging();
    let http = reqwest::Client::new();
    let aws = aws_config::load_from_env().await;
    let pool = common::db::connect(&aws).await?;
    let (templates, results) = (Templates::new(pool.clone()), Results::new(pool.clone()));
    let settings = Settings::new(http.clone(), std::env::var("APPCONFIG_URL").ok());
    // Without a queue and a workflow, submissions go straight to the admins (local development).
    let queue_url = std::env::var("LIBRARY_QUEUE_URL").ok();
    let (consumer, workflow) = match (queue_url, std::env::var("PUBLISH_STATE_MACHINE_ARN").ok()) {
        (Some(queue_url), Some(state_machine)) => {
            let publishing = Publishing::new(aws_sdk_sfn::Client::new(&aws), state_machine, templates.clone());
            let consumer = Consumer {
                queue: aws_sdk_sqs::Client::new(&aws),
                queue_url,
                templates: templates.clone(),
                results: results.clone(),
                publishing: publishing.clone(),
                settings: settings.clone(),
            };
            (Some(consumer), Workflow::Aws(publishing))
        }
        (None, None) => {
            tracing::warn!(
                "LOCAL MODE: no workflow is configured, submissions skip the checks and hosts may add results"
            );
            (None, Workflow::Local)
        }
        _ => anyhow::bail!("LIBRARY_QUEUE_URL and PUBLISH_STATE_MACHINE_ARN must be set together"),
    };
    let state = AppState {
        quizzes: Quizzes::new(pool),
        templates,
        results,
        hosts: Hosts::new(http.clone(), settings, env("HOSTS_URL")?),
        verifier: TokenVerifier::new(http.clone(), env("OIDC_ISSUER")?, env("OIDC_JWKS_URL")?, env("OIDC_CLIENT_ID")?),
        workflow,
    };
    let identity = TaskIdentity::detect(&http).await;
    let (stop, stopped) = watch::channel(false);
    tokio::spawn(async move {
        stop_signal().await;
        stop.send_replace(true);
    });
    let consume = async {
        if let Some(consumer) = consumer {
            consumer.run(stopped).await;
        }
        Ok(())
    };
    tokio::try_join!(serve(router(state), &identity), consume)?;
    Ok(())
}
