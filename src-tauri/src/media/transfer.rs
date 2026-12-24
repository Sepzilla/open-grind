use std::fmt::Display;
use std::time::Duration;

use grindr::{MediaFetcher, MediaStream};
use tauri::AppHandle;
use tokio::io::AsyncWriteExt;
use tokio::sync::OwnedSemaphorePermit;
use tokio::time::timeout;

use crate::error::MediaError;

use super::requested::Requested;
use super::target::Target;
use super::upstream::{refusal_detail, without_url};

const DOWNLOAD_IDLE: Duration = Duration::from_secs(60);

pub(super) struct Transfer {
	_permit: OwnedSemaphorePermit,
	stream: MediaStream,
	pub extension: &'static str,
	pub mime_type: &'static str,
}

impl Transfer {
	pub async fn open(
		app: &AppHandle,
		target: Target,
		album_content_type: &str,
	) -> Result<Self, MediaError> {
		let (_permit, stream) = timeout(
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
		let (extension, mime_type) = media_format(
			target.fetcher,
			stream.content_type.as_deref(),
			album_content_type,
		)?;
		Ok(Self {
			_permit,
			stream,
			extension,
			mime_type,
		})
	}
	pub async fn write(
		mut self,
		mut file: tokio::fs::File,
	) -> Result<u64, MediaError> {
		let stream = &mut self.stream;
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
		file.flush().await.map_err(io_error)?;
		Ok(written)
	}
}

pub(super) fn media_format(
	fetcher: MediaFetcher,
	response: Option<&str>,
	fallback: &str,
) -> Result<(&'static str, &'static str), MediaError> {
	let mime = match normalized_mime(response.unwrap_or_default()) {
		"" | "application/octet-stream" | "binary/octet-stream" => {
			normalized_mime(fallback)
		}
		specific => specific,
	};
	file_format(fetcher, mime)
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

pub(super) fn io_error(error: impl Display) -> MediaError {
	MediaError::Io {
		detail: error.to_string(),
	}
}
