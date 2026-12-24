pub mod recovery;

use std::io::{ErrorKind, SeekFrom};
use std::path::{Path, PathBuf};

use grindr::MediaFetcher;
use serde::{Deserialize, Serialize};
use tauri::http::{header, Response, StatusCode};
use tauri::{AppHandle, Manager, Runtime};
use tokio::fs::{self, File};
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio::sync::Mutex;

use crate::error::{AppError, MediaError};
use crate::state::AppState;

use super::range::{parse_range, Slice};
use super::response::{bounded_range, refused};
use super::target::Target;
use super::transfer::{io_error, Transfer};

// Serialize local mutations. Playback only reads committed manifests.
static WRITER: Mutex<()> = Mutex::const_new(());

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedAlbum {
	album_id: u64,
	owner_id: u64,
	name: Option<String>,
	timestamp: u64,
	files: Vec<SavedFile>,
	#[serde(default)]
	partial: bool,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SavedFile {
	content_id: u64,
	content_type: String,
	size: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IncomingFile {
	content_id: u64,
	content_type: String,
	url: String,
	remaining_views: Option<i64>,
	processing: bool,
}

impl IncomingFile {
	fn target(&self) -> Result<Target, MediaError> {
		if self.processing
			|| self.remaining_views.is_some_and(|n| n != -1)
			|| !self.url.starts_with("https://")
		{
			return Err(MediaError::NotMedia);
		}
		let fetcher = match self.content_type.split_once('/') {
			Some(("image", _)) => MediaFetcher::ImageLoader,
			Some(("video", _)) => MediaFetcher::MediaPlayer,
			_ => return Err(MediaError::NotMedia),
		};
		Ok(Target {
			fetcher,
			url: self.url.clone(),
		})
	}
}

fn account_dir<R: Runtime>(
	app: &AppHandle<R>,
	profile: u64,
) -> Result<PathBuf, MediaError> {
	let state = app.state::<AppState>();
	let client = state.client().map_err(io_error)?;
	let id =
		client.session_receiver().borrow().as_ref().and_then(|s| {
			s.credentials.profile_id.as_deref()?.parse::<u64>().ok()
		});
	if id != Some(profile) || cfg!(demo) {
		return Err(MediaError::OutsideReadableFolders);
	}
	Ok(app
		.path()
		.app_local_data_dir()
		.map_err(io_error)?
		.join("saved-albums")
		.join(profile.to_string()))
}

fn folder(root: &Path, owner: u64, album: u64) -> PathBuf {
	root.join(format!("{owner}-{album}"))
}

async fn create_folder(dir: &Path) -> std::io::Result<()> {
	let mut builder = fs::DirBuilder::new();
	builder.recursive(true);
	#[cfg(unix)]
	builder.mode(0o700);
	builder.create(dir).await
}

async fn manifest(dir: &Path) -> std::io::Result<SavedAlbum> {
	let bytes = fs::read(dir.join("album.json")).await?;
	Ok(serde_json::from_slice(&bytes)?)
}

async fn folders(root: &Path) -> std::io::Result<Vec<(u64, u64)>> {
	let mut entries = match fs::read_dir(root).await {
		Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
		result => result?,
	};
	let mut albums = Vec::new();
	while let Some(entry) = entries.next_entry().await? {
		if !entry.file_type().await?.is_dir() {
			continue;
		}
		let dir = entry.path();
		let Some((owner, id)) = entry.file_name().to_str().and_then(|s| {
			let (owner, id) = s.split_once('-')?;
			Some((owner.parse().ok()?, id.parse().ok()?))
		}) else {
			continue;
		};
		if dir != folder(root, owner, id) {
			continue;
		}
		albums.push((owner, id));
	}
	Ok(albums)
}

// Return only playable files, retaining expected sizes for repairs on disk.
async fn available(dir: &Path, mut album: SavedAlbum) -> SavedAlbum {
	let mut valid = Vec::new();
	for item in album.files {
		if recovery::present(dir, &item).await {
			valid.push(item);
		} else {
			album.partial = true;
		}
	}
	album.files = valid;
	album
}

// Listing must be read-only. Orphaned files may still be recoverable.
async fn list(root: &Path) -> std::io::Result<Vec<SavedAlbum>> {
	let mut albums = Vec::new();
	for (owner, id) in folders(root).await? {
		let dir = folder(root, owner, id);
		if let Ok(album) = manifest(&dir).await {
			if album.owner_id != owner || album.album_id != id {
				continue;
			}
			let album = available(&dir, album).await;
			if !album.files.is_empty() {
				albums.push(album);
			}
		}
	}
	Ok(albums)
}

#[tauri::command]
pub async fn list_saved_albums(
	app: AppHandle,
	profile_id: u64,
) -> Result<Vec<SavedAlbum>, AppError> {
	let root = account_dir(&app, profile_id)?;
	let _guard = WRITER.lock().await;
	let albums = list(&root).await.map_err(io_error)?;
	account_dir(&app, profile_id)?;
	Ok(albums)
}

#[tauri::command]
pub async fn delete_saved_album(
	app: AppHandle,
	profile_id: u64,
	owner_id: u64,
	album_id: u64,
) -> Result<(), AppError> {
	let _guard = WRITER.lock().await;
	let dir = folder(&account_dir(&app, profile_id)?, owner_id, album_id);
	match fs::remove_dir_all(dir).await {
		Err(e) if e.kind() != ErrorKind::NotFound => Err(io_error(e).into()),
		_ => Ok(()),
	}
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IncomingAlbum {
	owner_id: u64,
	album_id: u64,
	name: Option<String>,
	timestamp: u64,
	files: Vec<IncomingFile>,
}

#[tauri::command]
pub async fn save_local_album(
	app: AppHandle,
	profile_id: u64,
	album: IncomingAlbum,
) -> Result<SavedAlbum, AppError> {
	let _guard = WRITER.lock().await;
	let root = account_dir(&app, profile_id)?;
	if album.files.is_empty() || album.owner_id == profile_id {
		return Err(MediaError::NotMedia.into());
	}
	let dir = folder(&root, album.owner_id, album.album_id);
	create_folder(&dir).await.map_err(io_error)?;
	let mut saved = match manifest(&dir).await {
		Ok(previous)
			if previous.owner_id == album.owner_id
				&& previous.album_id == album.album_id =>
		{
			previous
		}
		Err(e) if e.kind() == ErrorKind::NotFound => SavedAlbum {
			album_id: album.album_id,
			owner_id: album.owner_id,
			name: None,
			timestamp: 0,
			partial: false,
			files: Vec::new(),
		},
		_ => return Err(MediaError::NotMedia.into()),
	};
	let mut unfinished = None;
	let result = async {
		for item in album.files {
			let target = item.target()?;
			if let Some(old) =
				saved.files.iter().find(|f| f.content_id == item.content_id)
			{
				if recovery::present(&dir, old).await {
					continue;
				}
				saved.files.retain(|f| f.content_id != item.content_id);
			}
			account_dir(&app, profile_id)?;
			let transfer =
				Transfer::open(&app, target, &item.content_type).await?;
			let content_type = transfer.mime_type.to_owned();
			let path = dir.join(item.content_id.to_string());
			let staging = dir.join(format!("{}.part", uuid::Uuid::new_v4()));
			let file = File::create_new(&staging).await.map_err(io_error)?;
			unfinished = Some(staging.clone());
			let size = transfer.write(file).await?;
			// An interrupted or failed transfer never replaces a complete local file.
			fs::rename(&staging, &path).await.map_err(io_error)?;
			unfinished = None;
			saved.files.push(SavedFile {
				content_id: item.content_id,
				content_type,
				size,
			});
		}
		if saved.partial || album.timestamp >= saved.timestamp {
			saved.timestamp = album.timestamp;
			saved.partial = false;
			saved.name = album.name;
		}
		account_dir(&app, profile_id)?;
		commit(&dir, &saved).await.map_err(io_error)
	}
	.await;
	if let Err(error) = result {
		if let Some(path) = unfinished {
			let _ = fs::remove_file(path).await;
		}
		// Leave complete files and any recovery manifest for a later scan.
		let _ = fs::remove_dir(&dir).await;
		return Err(error.into());
	}
	let visible = available(&dir, saved).await;
	account_dir(&app, profile_id)?;
	Ok(visible)
}

async fn commit(dir: &Path, album: &SavedAlbum) -> std::io::Result<()> {
	let temp = dir.join("pending.json");
	fs::write(&temp, serde_json::to_vec(album)?).await?;
	fs::rename(temp, dir.join("album.json")).await
}

// Only numeric IDs from the active account can resolve to a committed item.
fn ids(path: &str) -> Option<[u64; 4]> {
	let mut parts = path.strip_prefix("/s")?.split('_');
	let mut ids = [0; 4];
	for id in &mut ids {
		*id = parts.next()?.parse().ok()?;
	}
	parts.next().is_none().then_some(ids)
}

pub(super) async fn serve<R: Runtime>(
	app: &AppHandle<R>,
	path: &str,
	range: Option<&str>,
	head: bool,
	element: bool,
) -> Response<Vec<u8>> {
	let response = async {
		let [profile, owner, album, content] = ids(path)?;
		let dir = folder(&account_dir(app, profile).ok()?, owner, album);
		let saved = manifest(&dir).await.ok()?;
		if saved.owner_id != owner || saved.album_id != album {
			return None;
		}
		let item = saved.files.into_iter().find(|f| f.content_id == content)?;
		if !recovery::present(&dir, &item).await {
			return None;
		}
		let file = File::open(dir.join(content.to_string())).await.ok()?;
		if file.metadata().await.ok()?.len() != item.size {
			return None;
		}
		account_dir(app, profile).ok()?;
		if !head
			&& (element || cfg!(target_os = "android"))
			&& item.content_type.starts_with("video/")
		{
			return Some(
				super::stream::local_video(
					app,
					file,
					item.content_type,
					item.size,
					range,
				)
				.await,
			);
		}
		read_range(file, &item, range, head).await.ok()
	}
	.await;
	response.unwrap_or_else(|| refused(StatusCode::NOT_FOUND))
}

async fn read_range(
	mut file: File,
	item: &SavedFile,
	range: Option<&str>,
	head: bool,
) -> std::io::Result<Response<Vec<u8>>> {
	let total = usize::try_from(item.size).map_err(std::io::Error::other)?;
	let bounded = range.map(bounded_range);
	let mut response = Response::builder()
		.header(header::CACHE_CONTROL, "no-store")
		.header(header::ACCEPT_RANGES, "bytes")
		.header(header::CONTENT_TYPE, &item.content_type);
	let (start, end) = match parse_range(bounded.as_deref(), total) {
		Slice::Whole => (0, total),
		Slice::Part { start, end } => {
			response = response.status(206).header(
				header::CONTENT_RANGE,
				format!("bytes {start}-{}/{total}", end - 1),
			);
			(start, end)
		}
		Slice::Unsatisfiable => {
			return response
				.status(416)
				.header(header::CONTENT_RANGE, format!("bytes */{total}"))
				.body(Vec::new())
				.map_err(std::io::Error::other)
		}
	};
	let mut body = Vec::new();
	if !head {
		file.seek(SeekFrom::Start(start as u64)).await?;
		body.resize(end - start, 0);
		file.read_exact(&mut body).await?;
	}
	response
		.header(header::CONTENT_LENGTH, end - start)
		.body(body)
		.map_err(std::io::Error::other)
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn only_four_numeric_ids_are_accepted() {
		assert_eq!(ids("/s42_7_901_3"), Some([42, 7, 901, 3]));
		for path in [
			"/s42_7_901_../3",
			"/s42_7_901_3_5",
			"/s42_7_-1_3",
			"/s7_901_3",
			"/v42_7_901_3",
		] {
			assert!(ids(path).is_none());
		}
	}

	#[test]
	fn limited_and_processing_media_cannot_be_stored() {
		let mut item = IncomingFile {
			content_id: 1,
			content_type: "video/mp4".into(),
			url: "https://example.invalid/1".into(),
			remaining_views: None,
			processing: false,
		};
		assert!(item.target().is_ok());
		for n in [0, 1, 9, -2] {
			item.remaining_views = Some(n);
			assert!(item.target().is_err());
		}
		item.remaining_views = Some(-1);
		assert!(item.target().is_ok());
		item.processing = true;
		assert!(item.target().is_err());
	}

	#[tokio::test]
	async fn library_survives_reopening_and_ignores_uncommitted_files() {
		let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
		let account = root.join("42");
		let dir = folder(&account, 7, 901);
		fs::create_dir_all(&dir).await.unwrap();
		let path = dir.join("3");
		fs::write(&path, b"abcdef").await.unwrap();
		assert!(list(&account).await.unwrap().is_empty());
		assert!(path.exists());
		let album = SavedAlbum {
			album_id: 901,
			owner_id: 7,
			name: None,
			timestamp: 100,
			partial: false,
			files: vec![SavedFile {
				content_id: 3,
				content_type: "video/mp4".into(),
				size: 6,
			}],
		};
		commit(&dir, &album).await.unwrap();
		fs::write(dir.join("pending.json"), b"{").await.unwrap();
		fs::write(dir.join("4"), b"partial").await.unwrap();
		assert!(list(&root.join("43")).await.unwrap().is_empty());
		let albums = list(&account).await.unwrap();
		assert_eq!(albums.len(), 1);
		assert!(dir.join("4").exists());
		assert!(dir.join("pending.json").exists());
		let item = &albums[0].files[0];
		for (range, head, status, expected) in [
			(None, false, 200, "abcdef"),
			(Some("bytes=2-4"), false, 206, "cde"),
			(Some("bytes=-2"), false, 206, "ef"),
			(Some("bytes=6-"), false, 416, ""),
			(None, true, 200, ""),
		] {
			let response =
				read_range(File::open(&path).await.unwrap(), item, range, head)
					.await
					.unwrap();
			assert_eq!(response.status(), status);
			assert_eq!(response.body(), expected.as_bytes());
			assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
		}
		fs::remove_dir_all(root).await.unwrap();
	}
}
