//! Validation of Cognito access tokens.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::Context;
use axum::extract::{FromRef, FromRequestParts};
use axum::http::header::AUTHORIZATION;
use axum::http::request::Parts;
use jsonwebtoken::jwk::JwkSet;
use jsonwebtoken::{Algorithm, DecodingKey, Validation, decode, decode_header};
use serde::Deserialize;
use tokio::sync::{Mutex, RwLock};

use crate::error::ApiError;

const ADMIN_GROUP: &str = "admin";
const ACCESS_TOKEN_USE: &str = "access";
/// Limits how often unknown key IDs can trigger a JWKS download.
const MIN_REFRESH_INTERVAL: Duration = Duration::from_secs(60);
const JWKS_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Deserialize)]
struct Claims {
    sub: String,
    token_use: String,
    client_id: String,
    #[serde(default, rename = "cognito:groups")]
    groups: Vec<String>,
}

/// Signed-in host. The raw token is kept so that it can be forwarded to other services.
#[derive(Debug, Clone)]
pub struct Host {
    pub id: String,
    pub is_admin: bool,
    pub token: String,
}

/// Signed-in host in the `admin` group.
#[derive(Debug, Clone)]
pub struct Admin(pub Host);

#[derive(Debug, Clone)]
pub struct TokenVerifier(Arc<Inner>);

#[derive(Debug)]
struct Inner {
    http: reqwest::Client,
    issuer: String,
    jwks_url: String,
    client_id: String,
    keys: RwLock<HashMap<String, DecodingKey>>,
    last_refresh: Mutex<Option<Instant>>,
}

impl TokenVerifier {
    pub fn new(http: reqwest::Client, issuer: String, jwks_url: String, client_id: String) -> Self {
        Self(Arc::new(Inner {
            http,
            issuer,
            jwks_url,
            client_id,
            keys: RwLock::default(),
            last_refresh: Mutex::default(),
        }))
    }

    pub async fn verify(&self, token: &str) -> Result<Host, ApiError> {
        let key_id = decode_header(token).ok().and_then(|header| header.kid).ok_or(ApiError::Unauthorized)?;
        let key = self.key(&key_id).await?.ok_or(ApiError::Unauthorized)?;

        let mut validation = Validation::new(Algorithm::RS256);
        validation.set_issuer(&[&self.0.issuer]);
        validation.set_required_spec_claims(&["exp", "iss"]);
        // Cognito access tokens carry `client_id` instead of `aud`.
        validation.validate_aud = false;

        let claims = decode::<Claims>(token, &key, &validation).map_err(|_| ApiError::Unauthorized)?.claims;
        if claims.token_use != ACCESS_TOKEN_USE || claims.client_id != self.0.client_id {
            return Err(ApiError::Unauthorized);
        }
        Ok(Host {
            id: claims.sub,
            is_admin: claims.groups.iter().any(|group| group == ADMIN_GROUP),
            token: token.to_owned(),
        })
    }

    async fn key(&self, id: &str) -> Result<Option<DecodingKey>, ApiError> {
        if let Some(key) = self.0.keys.read().await.get(id) {
            return Ok(Some(key.clone()));
        }
        self.refresh(id).await.map_err(ApiError::Unavailable)?;
        Ok(self.0.keys.read().await.get(id).cloned())
    }

    async fn refresh(&self, id: &str) -> anyhow::Result<()> {
        let mut last_refresh = self.0.last_refresh.lock().await;
        let known = self.0.keys.read().await.contains_key(id);
        if known || last_refresh.is_some_and(|at| at.elapsed() < MIN_REFRESH_INTERVAL) {
            return Ok(());
        }
        let request = self.0.http.get(&self.0.jwks_url).timeout(JWKS_TIMEOUT);
        let jwks: JwkSet = request.send().await?.error_for_status()?.json().await.context("invalid JWKS")?;
        let mut keys = HashMap::new();
        for jwk in &jwks.keys {
            if let Some(id) = &jwk.common.key_id {
                keys.insert(id.clone(), DecodingKey::from_jwk(jwk)?);
            }
        }
        *self.0.keys.write().await = keys;
        *last_refresh = Some(Instant::now());
        Ok(())
    }
}

impl<S> FromRequestParts<S> for Host
where
    TokenVerifier: FromRef<S>,
    S: Send + Sync,
{
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, ApiError> {
        let header = parts.headers.get(AUTHORIZATION).and_then(|value| value.to_str().ok());
        let token = header.and_then(|value| value.strip_prefix("Bearer ")).ok_or(ApiError::Unauthorized)?;
        TokenVerifier::from_ref(state).verify(token).await
    }
}

impl<S> FromRequestParts<S> for Admin
where
    TokenVerifier: FromRef<S>,
    S: Send + Sync,
{
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, ApiError> {
        let host = Host::from_request_parts(parts, state).await?;
        if !host.is_admin {
            return Err(ApiError::Forbidden("admins only".into()));
        }
        Ok(Self(host))
    }
}
