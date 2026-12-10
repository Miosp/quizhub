//! Runtime settings from the AppConfig agent.

use std::collections::HashMap;
use std::time::Duration;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

const AGENT_TIMEOUT: Duration = Duration::from_secs(1);

/// Typed AppConfig profile with built-in defaults.
pub trait Profile: DeserializeOwned + Default {
    const NAME: &'static str;
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct Features {
    pub double_points: Flag,
    pub marketplace_enabled: Flag,
    /// Deliberately broken answer check, used to demonstrate automatic rollback.
    pub answer_check_v2: Flag,
}

impl Profile for Features {
    const NAME: &'static str = "features";
}

#[derive(Debug, Clone, Copy, Default, Deserialize)]
pub struct Flag {
    pub enabled: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct PlanLimits {
    pub max_players: u32,
    pub max_quizzes: u32,
    pub publish_per_month: u32,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(transparent)]
pub struct Plans(HashMap<String, PlanLimits>);

impl Plans {
    pub const FREE: &'static str = "free";

    pub fn limits(&self, plan: &str) -> Option<PlanLimits> {
        self.0.get(plan).copied()
    }
}

impl Default for Plans {
    fn default() -> Self {
        Self(HashMap::from([
            (Self::FREE.into(), PlanLimits { max_players: 50, max_quizzes: 20, publish_per_month: 3 }),
            ("pro".into(), PlanLimits { max_players: 500, max_quizzes: 200, publish_per_month: 30 }),
        ]))
    }
}

impl Profile for Plans {
    const NAME: &'static str = "plans";
}

#[derive(Debug, Clone, Deserialize)]
#[serde(default)]
pub struct GameSettings {
    pub answer_window_seconds: u32,
    pub reveal_seconds: u32,
    pub poll_interval_ms: u32,
    /// Share of `MarkPublished` commands that fail on purpose, 0.0 to 1.0.
    pub publish_failure_rate: f64,
}

impl Default for GameSettings {
    fn default() -> Self {
        Self { answer_window_seconds: 10, reveal_seconds: 5, poll_interval_ms: 1000, publish_failure_rate: 0.0 }
    }
}

impl Profile for GameSettings {
    const NAME: &'static str = "game-settings";
}

/// Timeouts and retries of calls between services.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(default)]
pub struct Resilience {
    /// Limit of one call to another service, its retries included.
    pub upstream_timeout_ms: u32,
    /// Extra attempts of idempotent requests after connection errors, timeouts and gateway errors.
    pub upstream_retries: u32,
    /// Must stay below `upstream_timeout_ms`, so that a busy join answers before its caller gives up.
    pub join_retry_budget_ms: u32,
}

impl Resilience {
    pub fn upstream_timeout(&self) -> Duration {
        Duration::from_millis(self.upstream_timeout_ms.into())
    }

    pub fn join_retry_budget(&self) -> Duration {
        Duration::from_millis(self.join_retry_budget_ms.into())
    }
}

impl Default for Resilience {
    fn default() -> Self {
        Self { upstream_timeout_ms: 2000, upstream_retries: 2, join_retry_budget_ms: 1500 }
    }
}

impl Profile for Resilience {
    const NAME: &'static str = "resilience";
}

/// Reads profiles from the AppConfig agent sidecar, which caches them locally.
#[derive(Debug, Clone)]
pub struct Settings {
    http: reqwest::Client,
    /// `http://localhost:2772/applications/<app>/environments/<env>/configurations`
    base_url: Option<String>,
}

impl Settings {
    pub fn new(http: reqwest::Client, base_url: Option<String>) -> Self {
        Self { http, base_url }
    }

    /// Built-in defaults only, for local runs and tests.
    pub fn defaults() -> Self {
        Self::new(reqwest::Client::new(), None)
    }

    /// Current value of a profile. The service keeps working on defaults if the agent is down.
    pub async fn get<P: Profile>(&self) -> P {
        let Some(base_url) = &self.base_url else {
            return P::default();
        };
        match self.fetch(base_url).await {
            Ok(profile) => profile,
            Err(error) => {
                tracing::warn!(profile = P::NAME, %error, "AppConfig agent failed, using defaults");
                P::default()
            }
        }
    }

    async fn fetch<P: Profile>(&self, base_url: &str) -> reqwest::Result<P> {
        let request = self.http.get(format!("{base_url}/{}", P::NAME)).timeout(AGENT_TIMEOUT);
        request.send().await?.error_for_status()?.json().await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resilience_defaults_match_the_deployed_profile() {
        let deployed = r#"{"upstream_timeout_ms":2000,"upstream_retries":2,"join_retry_budget_ms":1500}"#;
        assert_eq!(serde_json::from_str::<Resilience>(deployed).unwrap(), Resilience::default());
    }

    #[test]
    fn missing_resilience_fields_use_defaults() {
        let resilience: Resilience = serde_json::from_str(r#"{"upstream_retries":0}"#).unwrap();
        assert_eq!(resilience, Resilience { upstream_retries: 0, ..Resilience::default() });
    }

    #[test]
    fn join_retry_budget_stays_below_the_upstream_timeout() {
        let resilience = Resilience::default();
        assert!(resilience.join_retry_budget() < resilience.upstream_timeout());
    }
}
