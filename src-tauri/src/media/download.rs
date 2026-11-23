#[cfg(target_os = "android")]
mod android;
#[cfg(desktop)]
mod desktop;

use std::fmt::Display;
use std::time::Duration;

use grindr::{MediaFetcher, MediaStream};
use serde::Deserialize;
use tauri::AppHandle;
use tokio::io::AsyncWriteExt;
use tokio::time::timeout;

use crate::error::{AppError, MediaError};

use super::requested::Requested;
use super::target::{decode_target, Target};
use super::upstream::{refusal_detail, without_url};

#[cfg(target_os = "android")]
use android::{Destination, Location};
#[cfg(desktop)]
use desktop::{Destination, Location};

const DOWNLOAD_IDLE: Duration = Duration::from_secs(60);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlbumFile {
	path: String,
	content_type: String,
}

#[tauri::command]
pub async fn download_album(
	app: AppHandle,
	album_id: i64,
	files: Vec<AlbumFile>,
) -> Result<(), AppError> {
	let targets = files
		.into_iter()
		.map(|file| {
			let target =
				decode_target(&file.path).ok_or(MediaError::NotMedia)?;
			Ok((target, file.content_type))
		})
		.collect::<Result<Vec<_>, MediaError>>()?;
	if targets.is_empty() {
		return Ok(());
	}
	let Some(destination) = Destination::pick(&app, album_id).await? else {
		return Ok(());
	};
	let mut created = Vec::new();
	for (index, (target, content_type)) in targets.into_iter().enumerate() {
		if let Err(error) = save_item(
			&app,
			&destination,
			target,
			&content_type,
			index + 1,
			&mut created,
		)
		.await
		{
			destination.discard(created).await;
			return Err(error.into());
		}
	}
	Ok(())
}

async fn save_item(
	app: &AppHandle,
	destination: &Destination,
	target: Target,
	album_content_type: &str,
	number: usize,
	created: &mut Vec<Location>,
) -> Result<(), MediaError> {
	let (_permit, mut stream) = timeout(
		DOWNLOAD_IDLE,
		super::stream::open(
			app,
			&target.url,
			target.fetcher,
			&Requested::Whole,
		),
	)
	.await
	.map_err(io_error)?
	.map_err(|error| match refusal_detail(error) {
		Ok(failure) => io_error(failure.detail),
		Err(status) => {
			io_error(format!("Media request failed with status {status}"))
		}
	})?;
	if stream.status != 200 {
		return Err(io_error(format!(
			"Media request failed with status {}",
			stream.status
		)));
	}
	let content_type =
		normalized_mime(stream.content_type.as_deref().unwrap_or_default());
	let content_type = match content_type {
		"" | "application/octet-stream" | "binary/octet-stream" => {
			normalized_mime(album_content_type)
		}
		specific => specific,
	};
	let (extension, mime_type) = file_format(target.fetcher, content_type)?;
	let name = format!("{number:03}.{extension}");
	let (location, file) = destination.create(&name, mime_type).await?;
	created.push(location);
	write_stream(&mut stream, file).await
}

async fn write_stream(
	stream: &mut MediaStream,
	mut file: tokio::fs::File,
) -> Result<(), MediaError> {
	let mut written = 0;
	while let Some(chunk) = timeout(DOWNLOAD_IDLE, stream.chunk())
		.await
		.map_err(io_error)?
		.map_err(|error| io_error(without_url(error.to_string())))?
	{
		file.write_all(&chunk).await.map_err(io_error)?;
		written += chunk.len() as u64;
	}
	if written == 0
		|| stream
			.content_length
			.is_some_and(|length| length != written)
	{
		return Err(io_error("The media transfer was incomplete"));
	}
	file.flush().await.map_err(io_error)
}

fn file_format(
	fetcher: MediaFetcher,
	mime_type: &str,
) -> Result<(&'static str, &'static str), MediaError> {
	match (fetcher, mime_type) {
		(MediaFetcher::ImageLoader, "image/jpeg") => Ok(("jpg", "image/jpeg")),
		(MediaFetcher::ImageLoader, "image/bmp") => Ok(("bmp", "image/bmp")),
		(MediaFetcher::ImageLoader, "image/png") => Ok(("png", "image/png")),
		(MediaFetcher::ImageLoader, "image/webp") => Ok(("webp", "image/webp")),
		(MediaFetcher::ImageLoader, "image/gif") => Ok(("gif", "image/gif")),
		(MediaFetcher::ImageLoader, "image/avif") => Ok(("avif", "image/avif")),
		(MediaFetcher::ImageLoader, "image/heic") => Ok(("heic", "image/heic")),
		(MediaFetcher::ImageLoader, "image/heif") => Ok(("heif", "image/heif")),
		(MediaFetcher::ImageLoader, "image/tiff") => Ok(("tiff", "image/tiff")),
		(MediaFetcher::MediaPlayer, "video/mp4") => Ok(("mp4", "video/mp4")),
		(MediaFetcher::MediaPlayer, "video/quicktime") => {
			Ok(("mov", "video/quicktime"))
		}
		(MediaFetcher::MediaPlayer, "video/webm") => Ok(("webm", "video/webm")),
		(MediaFetcher::MediaPlayer, "video/x-m4v") => {
			Ok(("m4v", "video/x-m4v"))
		}
		_ => Err(MediaError::NotMedia),
	}
}

fn normalized_mime(value: &str) -> &str {
	value.split(';').next().unwrap_or_default().trim()
}

fn folder_name(album_id: i64) -> String {
	format!("Open Grind album {album_id}")
}

fn io_error(error: impl Display) -> MediaError {
	MediaError::Io {
		detail: error.to_string(),
	}
}
