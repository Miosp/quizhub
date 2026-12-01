//! Automated checks of submitted templates.

use anyhow::{Context, ensure};
use aws_sdk_rekognition::types::{Image, S3Object};
use aws_sdk_s3::operation::head_object::HeadObjectError;
use common::quiz::is_image_key;
use futures::{StreamExt, TryStreamExt, stream};
use serde::{Deserialize, Serialize};

use crate::NotReady;

/// English words that are rejected as whole words.
const BANNED_WORDS: [&str; 10] =
    ["asshole", "bitch", "bullshit", "cunt", "fuck", "fucked", "fucker", "fucking", "motherfucker", "shit"];
/// Beginnings of Polish words, since these are inflected.
const BANNED_STEMS: [&str; 10] =
    ["chuj", "huj", "jeban", "jebać", "kurew", "kurw", "pierdol", "pizd", "skurwy", "wypierdal"];

const MIN_CONFIDENCE: f32 = 80.0;
const CHECK_CONCURRENCY: usize = 5;

#[derive(Debug, Clone, Deserialize)]
pub struct Texts {
    pub texts: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Images {
    pub image_keys: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Verdict {
    pub ok: bool,
    pub reasons: Vec<String>,
}

impl From<Vec<String>> for Verdict {
    fn from(reasons: Vec<String>) -> Self {
        Self { ok: reasons.is_empty(), reasons }
    }
}

pub fn check_texts(texts: &[String]) -> Verdict {
    let words = texts.iter().flat_map(|text| text.split(|character: char| !character.is_alphanumeric()));
    let mut banned: Vec<String> = words.map(str::to_lowercase).filter(|word| is_banned(word)).collect();
    banned.sort();
    banned.dedup();
    banned.into_iter().map(|word| format!("banned word: {word}")).collect::<Vec<_>>().into()
}

fn is_banned(word: &str) -> bool {
    BANNED_WORDS.contains(&word) || BANNED_STEMS.iter().any(|stem| word.starts_with(stem))
}

pub async fn check_images(
    s3: &aws_sdk_s3::Client,
    rekognition: &aws_sdk_rekognition::Client,
    bucket: &str,
    keys: &[String],
) -> anyhow::Result<Verdict> {
    let reasons: Vec<Vec<String>> = stream::iter(keys)
        .map(|key| check_image(s3, rekognition, bucket, key))
        .buffered(CHECK_CONCURRENCY)
        .try_collect()
        .await?;
    Ok(reasons.concat().into())
}

async fn check_image(
    s3: &aws_sdk_s3::Client,
    rekognition: &aws_sdk_rekognition::Client,
    bucket: &str,
    key: &str,
) -> anyhow::Result<Vec<String>> {
    ensure!(is_image_key(key), "{key} is not an image key");
    match s3.head_object().bucket(bucket).key(key).send().await {
        Ok(_) => {}
        Err(error) if matches!(error.as_service_error(), Some(HeadObjectError::NotFound(_))) => {
            return Err(NotReady(key.to_owned()).into());
        }
        Err(error) => return Err(error).context("looking up an image"),
    }
    let image = Image::builder().s3_object(S3Object::builder().bucket(bucket).name(key).build()).build();
    let request = rekognition.detect_moderation_labels().image(image).min_confidence(MIN_CONFIDENCE);
    let output = request.send().await.context("moderating an image")?;
    let labels = output.moderation_labels().iter().filter_map(|label| label.name());
    Ok(labels.map(|label| format!("image {key}: {label}")).collect())
}
