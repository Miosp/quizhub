//! Activity log of AWS and application events.

use std::collections::HashMap;

use aws_sdk_dynamodb::Client;
use aws_sdk_dynamodb::types::AttributeValue;
use chrono::{DateTime, Duration, SecondsFormat, Utc};
use serde::Deserialize;
use serde_json::Value;

const RETENTION: Duration = Duration::days(7);

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub struct Activity {
    pub id: String,
    pub time: DateTime<Utc>,
    pub source: String,
    pub detail_type: String,
    pub detail: Value,
}

/// Stores an event; a repeated delivery overwrites its own item.
pub async fn log(client: &Client, table: &str, activity: Activity) -> anyhow::Result<()> {
    let time = activity.time.to_rfc3339_opts(SecondsFormat::Millis, true);
    let expires = (activity.time + RETENTION).timestamp();
    let item = HashMap::from([
        ("pk", AttributeValue::S(format!("ACTIVITY#{}", activity.time.format("%Y-%m-%d")))),
        ("sk", AttributeValue::S(format!("{time}#{}", activity.id))),
        ("source", AttributeValue::S(activity.source)),
        ("detailType", AttributeValue::S(activity.detail_type)),
        ("detail", AttributeValue::S(activity.detail.to_string())),
        ("time", AttributeValue::S(time)),
        ("ttl", AttributeValue::N(expires.to_string())),
    ]);
    let item = item.into_iter().map(|(name, value)| (name.to_owned(), value)).collect();
    client.put_item().table_name(table).set_item(Some(item)).send().await?;
    Ok(())
}
