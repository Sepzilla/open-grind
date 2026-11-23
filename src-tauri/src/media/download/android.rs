use tauri::AppHandle;
use tauri_plugin_android_fs::{AndroidFsExt, FileUri};
use tokio::fs::File;

use crate::error::MediaError;

use super::{folder_name, io_error};

pub(super) type Location = FileUri;

pub(super) struct Destination {
	app: AppHandle,
	dir: FileUri,
}

impl Destination {
	pub(super) async fn pick(
		app: &AppHandle,
		album_id: i64,
	) -> Result<Option<Self>, MediaError> {
		let fs = app.android_fs_async();
		let Some(parent) = fs
			.file_picker()
			.pick_dir(None, true)
			.await
			.map_err(io_error)?
		else {
			return Ok(None);
		};
		let dir = fs
			.create_new_dir(&parent, folder_name(album_id))
			.await
			.map_err(io_error)?;
		Ok(Some(Self {
			app: app.clone(),
			dir,
		}))
	}

	pub(super) async fn create(
		&self,
		name: &str,
		mime_type: &str,
	) -> Result<(Location, File), MediaError> {
		let fs = self.app.android_fs_async();
		let uri = fs
			.create_new_file(&self.dir, name, Some(mime_type))
			.await
			.map_err(io_error)?;
		match fs.open_file_writable(&uri).await {
			Ok(file) => Ok((uri, File::from_std(file))),
			Err(error) => {
				let _ = fs.remove_file(&uri).await;
				Err(io_error(error))
			}
		}
	}

	pub(super) async fn discard(&self, created: Vec<Location>) {
		let fs = self.app.android_fs_async();
		for uri in created {
			let _ = fs.remove_file(&uri).await;
		}
		let _ = fs.remove_dir(&self.dir).await;
	}
}
