use axum::extract::{FromRef, Path, State};
use axum::http::StatusCode;
use axum::routing::{get, post, put};
use axum::{Json, Router};
use common::auth::{Admin, Host, TokenVerifier};
use common::error::{ApiError, ApiResult};
use common::quiz::has_length;
use common::settings::{PlanLimits, Plans, Settings};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::store::{Profile, Store};

const MAX_DISPLAY_NAME_LENGTH: usize = 40;

#[derive(Debug, Clone, FromRef)]
pub struct AppState {
    pub store: Store,
    pub verifier: TokenVerifier,
    pub settings: Settings,
}

pub fn router(state: AppState) -> Router {
    Router::new()
        .route("/ready", get(ready))
        .route("/me", get(profile).put(rename))
        .route("/me/plan", get(plan))
        .route("/me/publish-usage", post(use_publish_quota))
        .route("/hosts/{id}/plan", put(set_plan))
        .with_state(state)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Rename {
    display_name: String,
}

#[derive(Deserialize)]
struct SetPlan {
    plan: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UsePublishQuota {
    submission_id: Uuid,
}

#[derive(Serialize)]
struct PlanView {
    plan: String,
    limits: PlanLimits,
}

async fn ready(State(store): State<Store>) -> ApiResult<StatusCode> {
    store.ping().await.map_err(|error| ApiError::Unavailable(error.into()))?;
    Ok(StatusCode::OK)
}

async fn profile(State(store): State<Store>, host: Host) -> ApiResult<Json<Profile>> {
    Ok(Json(store.profile(&host.id).await?))
}

async fn rename(State(store): State<Store>, host: Host, Json(body): Json<Rename>) -> ApiResult<Json<Profile>> {
    let display_name = body.display_name.trim();
    if !has_length(display_name, MAX_DISPLAY_NAME_LENGTH) {
        return Err(ApiError::bad_request(format!("name must have 1 to {MAX_DISPLAY_NAME_LENGTH} characters")));
    }
    store.profile(&host.id).await?;
    store.rename(&host.id, display_name).await?;
    Ok(Json(store.profile(&host.id).await?))
}

async fn plan(State(state): State<AppState>, host: Host) -> ApiResult<Json<PlanView>> {
    Ok(Json(plan_of(&state, &host.id).await?))
}

async fn use_publish_quota(
    State(state): State<AppState>,
    host: Host,
    Json(body): Json<UsePublishQuota>,
) -> ApiResult<StatusCode> {
    let quota = plan_of(&state, &host.id).await?.limits.publish_per_month;
    if !state.store.use_publish_quota(&host.id, body.submission_id, quota).await? {
        return Err(ApiError::conflict("publish_quota_used", "the monthly publish quota is used up"));
    }
    Ok(StatusCode::NO_CONTENT)
}

async fn set_plan(
    State(state): State<AppState>,
    _: Admin,
    Path(id): Path<String>,
    Json(body): Json<SetPlan>,
) -> ApiResult<StatusCode> {
    let plans: Plans = state.settings.get().await;
    plans.limits(&body.plan).ok_or_else(|| ApiError::bad_request("unknown plan"))?;
    if !state.store.set_plan(&id, &body.plan).await? {
        return Err(ApiError::NotFound("host"));
    }
    Ok(StatusCode::NO_CONTENT)
}

/// Plans removed from the settings fall back to the free limits.
async fn plan_of(state: &AppState, host_id: &str) -> ApiResult<PlanView> {
    let plan = state.store.profile(host_id).await?.plan;
    let plans: Plans = state.settings.get().await;
    let limits = plans
        .limits(&plan)
        .or_else(|| plans.limits(Plans::FREE))
        .ok_or_else(|| anyhow::anyhow!("the plans profile has no free plan"))?;
    Ok(PlanView { plan, limits })
}
