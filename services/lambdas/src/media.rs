//! Public copies of the images of published templates.

use anyhow::{Context, ensure};
use aws_sdk_s3::Client;
use aws_sdk_s3::types::{Delete, ObjectIdentifier};
use common::quiz::{IMAGE_KEY_PREFIX, is_image_key};
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Copy {
    pub template_id: Uuid,
    pub image_keys: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Removal {
    pub template_id: Uuid,
}

fn public_prefix(template_id: Uuid) -> String {
    format!("public/{template_id}/")
}

pub async fn copy_to_public(client: &Client, bucket: &str, copy: Copy) -> anyhow::Result<Value> {
    for key in &copy.image_keys {
        ensure!(is_image_key(key), "{key} is not an image key");
        let name = key.strip_prefix(IMAGE_KEY_PREFIX).unwrap_or(key);
        // Image keys have no characters that would need URL encoding here.
        let request = client.copy_object().copy_source(format!("{bucket}/{key}")).bucket(bucket);
        let target = format!("{}{name}", public_prefix(copy.template_id));
        request.key(target).send().await.with_context(|| format!("copying {key}"))?;
    }
    Ok(json!({}))
}

pub async fn delete_public(client: &Client, bucket: &str, removal: Removal) -> anyhow::Result<Value> {
    let request = client.list_objects_v2().bucket(bucket).prefix(public_prefix(removal.template_id));
    let mut pages = request.into_paginator().send();
    while let Some(page) = pages.next().await {
        let keys = page?.contents.unwrap_or_default().into_iter().filter_map(|object| object.key);
        let objects: Vec<_> = keys.map(|key| ObjectIdentifier::builder().key(key).build()).collect::<Result<_, _>>()?;
        if objects.is_empty() {
            continue;
        }
        let delete = Delete::builder().set_objects(Some(objects)).quiet(true).build()?;
        let output = client.delete_objects().bucket(bucket).delete(delete).send().await?;
        ensure!(output.errors().is_empty(), "objects could not be deleted: {:?}", output.errors());
    }
    Ok(json!({}))
}
