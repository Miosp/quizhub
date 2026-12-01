//! Test support: throwaway databases and an OpenID Connect issuer.

use std::time::{SystemTime, UNIX_EPOCH};

use aws_sdk_dynamodb::Client;
use aws_sdk_dynamodb::config::{BehaviorVersion, Config, Credentials, Region};
use aws_sdk_dynamodb::types::{AttributeDefinition, BillingMode, KeySchemaElement, KeyType, ScalarAttributeType};
use axum::routing::get;
use axum::{Json, Router};
use base64::Engine;
use base64::prelude::BASE64_URL_SAFE_NO_PAD;
use jsonwebtoken::{Algorithm, EncodingKey, Header, encode};
use rsa::pkcs1::EncodeRsaPrivateKey;
use rsa::traits::PublicKeyParts;
use serde_json::{Value, json};
use sqlx::migrate::Migrator;
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use sqlx::{AssertSqlSafe, ConnectOptions, PgPool};
use tokio::net::TcpListener;
use uuid::Uuid;

const DEFAULT_POSTGRES: &str = "postgres://quizhub:quizhub@localhost:5433/postgres";
const DEFAULT_DYNAMODB: &str = "http://localhost:8000";
const KEY_BITS: usize = 2048;
const KEY_ID: &str = "test-key";
const TOKEN_LIFETIME_SECONDS: u64 = 600;
pub const CLIENT_ID: &str = "test-client";

/// Creates an empty database and migrates it.
pub async fn database(migrator: &Migrator) -> PgPool {
    let url = std::env::var("ADMIN_DATABASE_URL").unwrap_or_else(|_| DEFAULT_POSTGRES.into());
    let options: PgConnectOptions = url.parse().expect("valid database URL");
    let name = format!("test_{}", Uuid::new_v4().simple());
    let mut admin = options.connect().await.expect("PostgreSQL is running");
    sqlx::query(AssertSqlSafe(format!("CREATE DATABASE {name}"))).execute(&mut admin).await.unwrap();
    let pool = PgPoolOptions::new().max_connections(5).connect_with(options.database(&name)).await.unwrap();
    migrator.run(&pool).await.unwrap();
    pool
}

/// Creates an empty game table and returns its name.
pub async fn game_table() -> (Client, String) {
    let endpoint = std::env::var("DYNAMODB_ENDPOINT").unwrap_or_else(|_| DEFAULT_DYNAMODB.into());
    let config = Config::builder()
        .behavior_version(BehaviorVersion::latest())
        .region(Region::new("eu-central-1"))
        .credentials_provider(Credentials::new("test", "test", None, None, "test"))
        .endpoint_url(endpoint)
        .build();
    let client = Client::from_conf(config);
    let table = format!("game-{}", Uuid::new_v4());
    let attribute = |name: &str| {
        AttributeDefinition::builder().attribute_name(name).attribute_type(ScalarAttributeType::S).build().unwrap()
    };
    let key = |name: &str, kind| KeySchemaElement::builder().attribute_name(name).key_type(kind).build().unwrap();
    client
        .create_table()
        .table_name(&table)
        .billing_mode(BillingMode::PayPerRequest)
        .attribute_definitions(attribute("pk"))
        .attribute_definitions(attribute("sk"))
        .key_schema(key("pk", KeyType::Hash))
        .key_schema(key("sk", KeyType::Range))
        .send()
        .await
        .expect("DynamoDB Local is running");
    (client, table)
}

/// Serves a router on a free port and returns its base URL.
pub async fn spawn(router: Router) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    url
}

/// Issues access tokens shaped like those of Cognito.
pub struct Issuer {
    pub url: String,
    key: EncodingKey,
}

impl Issuer {
    pub async fn start() -> Self {
        let private = rsa::PrivateKey::new(&mut rand::rng(), KEY_BITS).unwrap();
        let jwks = json!({ "keys": [{
            "kty": "RSA", "alg": "RS256", "use": "sig", "kid": KEY_ID,
            "n": BASE64_URL_SAFE_NO_PAD.encode(private.n().to_be_bytes_trimmed_vartime()),
            "e": BASE64_URL_SAFE_NO_PAD.encode(private.e().to_be_bytes_trimmed_vartime()),
        }]});
        let url = spawn(Router::new().route("/jwks.json", get(move || async move { Json(jwks) }))).await;
        let key = EncodingKey::from_rsa_der(private.to_pkcs1_der().unwrap().as_bytes());
        Self { url, key }
    }

    pub fn jwks_url(&self) -> String {
        format!("{}/jwks.json", self.url)
    }

    pub fn token(&self, subject: &str, groups: &[&str]) -> String {
        self.token_with(subject, groups, json!({}))
    }

    /// Token whose claims are overridden, to test rejections.
    pub fn token_with(&self, subject: &str, groups: &[&str], overrides: Value) -> String {
        let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs();
        let mut claims = json!({
            "sub": subject, "iss": self.url, "exp": now + TOKEN_LIFETIME_SECONDS,
            "token_use": "access", "client_id": CLIENT_ID, "cognito:groups": groups,
        });
        claims.as_object_mut().unwrap().extend(overrides.as_object().unwrap().clone());
        let header = Header { kid: Some(KEY_ID.into()), ..Header::new(Algorithm::RS256) };
        encode(&header, &claims, &self.key).unwrap()
    }
}
