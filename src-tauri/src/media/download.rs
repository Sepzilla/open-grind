#[cfg(target_os = "android")]
mod android;
#[cfg(desktop)]
mod desktop;

use serde::Deserialize;
use tauri::AppHandle;

use crate::error::{AppError, MediaError};

use super::target::{decode_target, Target};
use super::transfer::{io_error, Transfer};

#[cfg(target_os = "android")]
use android::{Destination, Location};
#[cfg(desktop)]
use desktop::{Destination, Location};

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
	let transfer = Transfer::open(app, target, album_content_type).await?;
	let name = format!("{number:03}.{}", transfer.extension);
	let (location, file) =
		destination.create(&name, transfer.mime_type).await?;
	created.push(location);
	transfer.write(file).await?;
	Ok(())
}

fn folder_name(album_id: i64) -> String {
	format!("Open Grind album {album_id}")
}
