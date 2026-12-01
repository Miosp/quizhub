//! Shrinks uploaded images.

use std::io::Cursor;

use anyhow::{Context, ensure};
use aws_sdk_s3::Client;
use aws_sdk_s3::primitives::ByteStream;
use common::quiz::{IMAGE_KEY_PREFIX, is_image_key};
use image::codecs::jpeg::JpegEncoder;
use image::imageops::{self, FilterType};
use image::{DynamicImage, ImageDecoder, ImageReader, Limits, Rgba, RgbaImage};
use serde::Deserialize;

const UPLOAD_PREFIX: &str = "uploads/";
const MAX_UPLOAD_BYTES: i64 = 10 * 1024 * 1024;
/// Keeps small files that decode to huge images from exhausting the memory.
const MAX_DECODED_BYTES: u64 = 256 * 1024 * 1024;
const MAX_UPLOAD_SIDE: u32 = 10_000;
const MAX_SIDE: u32 = 1280;
const JPEG_QUALITY: u8 = 80;
const JPEG_TYPE: &str = "image/jpeg";
const WHITE: Rgba<u8> = Rgba([255, 255, 255, 255]);

#[derive(Debug, Clone, Deserialize)]
pub struct ObjectCreated {
    pub object: Object,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Object {
    pub key: String,
}

/// Writes `resized/<name>.jpg` for `uploads/<name>`. JPEG, because Rekognition does not read WebP.
pub async fn resize_upload(client: &Client, bucket: &str, event: ObjectCreated) -> anyhow::Result<()> {
    let key = event.object.key;
    let target = key.strip_prefix(UPLOAD_PREFIX).map(|name| format!("{IMAGE_KEY_PREFIX}{name}.jpg"));
    let Some(target) = target.filter(|target| is_image_key(target)) else {
        tracing::warn!(key, "not an image upload");
        return Ok(());
    };
    let upload = client.get_object().bucket(bucket).key(&key).send().await.context("reading the upload")?;
    if upload.content_length().is_none_or(|length| length > MAX_UPLOAD_BYTES) {
        tracing::warn!(key, "upload is too large");
        return Ok(());
    }
    let bytes = upload.body.collect().await?.into_bytes();
    match tokio::task::spawn_blocking(move || resize(&bytes)).await? {
        Ok(resized) => {
            let request = client.put_object().bucket(bucket).key(target).content_type(JPEG_TYPE);
            request.body(ByteStream::from(resized)).send().await.context("writing the resized image")?;
        }
        // Repeating this would not help.
        Err(error) => tracing::warn!(key, error = format!("{error:#}"), "upload is not a usable image"),
    }
    Ok(())
}

/// The result carries no metadata, such as the place where a photo was taken.
pub fn resize(bytes: &[u8]) -> anyhow::Result<Vec<u8>> {
    let mut reader = ImageReader::new(Cursor::new(bytes)).with_guessed_format()?;
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_UPLOAD_SIDE);
    limits.max_image_height = Some(MAX_UPLOAD_SIDE);
    limits.max_alloc = Some(MAX_DECODED_BYTES);
    reader.limits(limits);
    let mut decoder = reader.into_decoder()?;
    ensure!(decoder.total_bytes() <= MAX_DECODED_BYTES, "image is too large");
    let orientation = decoder.orientation()?;
    let mut image = DynamicImage::from_decoder(decoder)?;
    if image.width().max(image.height()) > MAX_SIDE {
        image = image.resize(MAX_SIDE, MAX_SIDE, FilterType::Triangle);
    }
    image.apply_orientation(orientation);
    let mut flat = RgbaImage::from_pixel(image.width(), image.height(), WHITE);
    imageops::overlay(&mut flat, &image, 0, 0);
    let mut output = Vec::new();
    let encoder = JpegEncoder::new_with_quality(&mut output, JPEG_QUALITY);
    DynamicImage::from(flat).into_rgb8().write_with_encoder(encoder)?;
    Ok(output)
}
