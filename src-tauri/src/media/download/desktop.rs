use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use tauri::AppHandle;
use tauri_plugin_dialog::DialogExt;
use tokio::fs::{self, File};

use crate::error::MediaError;

use super::{folder_name, io_error};

pub(super) type Location = PathBuf;

pub(super) struct Destination(PathBuf);

impl Destination {
	pub(super) async fn pick(
		app: &AppHandle,
		album_id: i64,
	) -> Result<Option<Self>, MediaError> {
		let (send, receive) = tokio::sync::oneshot::channel();
		app.dialog().file().pick_folder(move |folder| {
			let _ = send.send(folder);
		});
		let Some(folder) = receive.await.map_err(io_error)? else {
			return Ok(None);
		};
		let parent = folder.into_path().map_err(io_error)?;
		Ok(Some(Self(create_album_dir(&parent, album_id).await?)))
	}

	pub(super) async fn create(
		&self,
		name: &str,
		_mime_type: &str,
	) -> Result<(Location, File), MediaError> {
		let path = self.0.join(name);
		let file = File::create_new(&path).await.map_err(io_error)?;
		Ok((path, file))
	}

	pub(super) async fn discard(&self, created: Vec<Location>) {
		for path in created {
			let _ = fs::remove_file(path).await;
		}
		let _ = fs::remove_dir(&self.0).await;
	}
}

async fn create_album_dir(
	parent: &Path,
	album_id: i64,
) -> Result<PathBuf, MediaError> {
	let name = folder_name(album_id);
	let mut counter = 1;
	loop {
		let path = match counter {
			1 => parent.join(&name),
			_ => parent.join(format!("{name} ({counter})")),
		};
		match fs::create_dir(&path).await {
			Ok(()) => return Ok(path),
			Err(error) if error.kind() == ErrorKind::AlreadyExists => {
				counter += 1
			}
			Err(error) => return Err(io_error(error)),
		}
	}
}
