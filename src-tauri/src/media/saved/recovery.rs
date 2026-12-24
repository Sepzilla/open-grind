//! Recover only files in the active profile's album store or complete cache
//! hits matching an eligible incoming share. No network or external storage.
use std::collections::{BTreeMap, HashSet};
use std::io::{self, Read};
use std::path::{Path, PathBuf};

use serde::Serialize;
use tauri::{AppHandle, Manager};
use tokio::fs;

use crate::error::AppError;
use crate::{photo::source, video};

use super::super::{
	cache::cache_key,
	transfer::{io_error, media_format},
	MediaProxy,
};
use super::{
	account_dir, commit, folder, folders, list, IncomingAlbum, SavedAlbum,
	SavedFile, WRITER,
};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
	albums: Vec<SavedAlbum>,
	restored: usize,
	failed: usize,
}

pub(super) async fn present(dir: &Path, item: &SavedFile) -> bool {
	item.size > 0
		&& fs::symlink_metadata(dir.join(item.content_id.to_string()))
			.await
			.is_ok_and(|m| m.is_file() && m.len() == item.size)
}

async fn read_index(
	dir: &Path,
	name: &str,
	owner: u64,
	id: u64,
) -> io::Result<Option<SavedAlbum>> {
	let path = dir.join(name);
	match fs::symlink_metadata(&path).await {
		Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
		Ok(meta) if !meta.is_file() => {
			return Err(io::Error::other("Unexpected album index"))
		}
		other => {
			other?;
		}
	}
	let bytes = fs::read(path).await?;
	let Ok(album) = serde_json::from_slice::<SavedAlbum>(&bytes) else {
		return Ok(None);
	};
	if album.owner_id != owner || album.album_id != id {
		return Err(io::Error::other("Mismatched album index"));
	}
	Ok(Some(album))
}

// Older builds wrote directly to numeric files. A name alone isn't proof
// that the transfer finished. Validate originals without an intact index.
fn inspect(path: PathBuf, size: u64) -> Option<&'static str> {
	let mut file = std::fs::File::open(path).ok()?;
	let mut head = [0u8; 12];
	file.read_exact(&mut head).ok()?;
	if video::sniff::is_video(&head) {
		// The playback parser tolerates truncated boxes. Recovery must
		// check each declared size against the actual bytes on disk.
		let mut start = 0;
		let mut media = false;
		while start < size {
			let span = video::boxes::Span { start, end: size };
			let part = video::boxes::header(&mut file, span).ok()??;
			if part.is(b"mdat") {
				let mut length = [0u8; 4];
				video::boxes::read_at(&mut file, start, &mut length).ok()?;
				if length == [0; 4] {
					return None;
				}
				media |= part.body.size() > 0;
			}
			start = part.body.end;
		}
		if !media {
			return None;
		}
		video::probe::probe(&mut file).ok()??;
		return Some(if &head[8..12] == b"qt  " {
			"video/quicktime"
		} else {
			"video/mp4"
		});
	}
	if size < 12 || size > 64 * 1024 * 1024 {
		return None;
	}
	let format = source::sniff(&head)?;
	let mut bytes = head.to_vec();
	file.take(size - 12).read_to_end(&mut bytes).ok()?;
	if bytes.len() as u64 != size {
		return None;
	}
	let mime = match format {
		source::Format::Jpeg if bytes.ends_with(&[0xff, 0xd9]) => "image/jpeg",
		source::Format::Png if bytes.ends_with(b"IEND\xaeB\x60\x82") => {
			"image/png"
		}
		source::Format::Webp
			if u32::from_le_bytes(head[4..8].try_into().ok()?) as u64 + 8
				== size =>
		{
			"image/webp"
		}
		source::Format::Gif if bytes.ends_with(b";") => "image/gif",
		source::Format::Bmp => "image/bmp",
		source::Format::Tiff => "image/tiff",
		_ => return None,
	};
	source::decode(format, &bytes)?;
	Some(mime)
}

async fn recover_folder(
	root: &Path,
	owner: u64,
	id: u64,
	candidate: Option<IncomingAlbum>,
	proxy: &MediaProxy,
	generation: u64,
) -> io::Result<usize> {
	let dir = folder(root, owner, id);
	let exists = match fs::symlink_metadata(&dir).await {
		Ok(meta) if meta.is_dir() => true,
		Ok(_) => return Err(io::Error::other("Unexpected album folder")),
		Err(e) if e.kind() == io::ErrorKind::NotFound => false,
		Err(e) => return Err(e),
	};
	let current = read_index(&dir, "album.json", owner, id).await?;
	let pending = read_index(&dir, "pending.json", owner, id).await?;
	let mut saved = current.unwrap_or_else(|| SavedAlbum {
		album_id: id,
		owner_id: owner,
		name: pending
			.as_ref()
			.and_then(|a| a.name.clone())
			.or_else(|| candidate.as_ref().and_then(|a| a.name.clone())),
		timestamp: pending
			.as_ref()
			.map(|a| a.timestamp)
			.or_else(|| candidate.as_ref().map(|a| a.timestamp))
			.unwrap_or(0),
		partial: true,
		files: Vec::new(),
	});
	let mut known = HashSet::new();
	let mut missing = BTreeMap::new();
	let mut valid = Vec::new();
	for file in saved.files {
		if present(&dir, &file).await && known.insert(file.content_id) {
			valid.push(file);
		} else {
			missing.insert(file.content_id, file);
		}
	}
	let before = valid.len();
	if let Some(pending) = pending {
		for item in pending.files {
			if !known.contains(&item.content_id) && present(&dir, &item).await {
				known.insert(item.content_id);
				valid.push(item);
			} else {
				missing.insert(item.content_id, item);
			}
		}
	}
	if exists {
		let mut entries = fs::read_dir(&dir).await?;
		let mut orphans = BTreeMap::new();
		while let Some(entry) = entries.next_entry().await? {
			let Some(content) = entry
				.file_name()
				.to_str()
				.and_then(|s| s.parse::<u64>().ok())
			else {
				continue;
			};
			if known.contains(&content)
				|| missing.contains_key(&content)
				|| entry.file_name()
					!= std::ffi::OsStr::new(&content.to_string())
				|| !entry.file_type().await?.is_file()
			{
				continue;
			}
			let meta = entry.metadata().await?;
			let size = meta.len();
			let path = entry.path();
			if let Some(mime) =
				tokio::task::spawn_blocking(move || inspect(path, size))
					.await
					.map_err(io::Error::other)?
			{
				if saved.timestamp == 0 {
					saved.timestamp = meta
						.modified()
						.ok()
						.and_then(|t| {
							t.duration_since(std::time::UNIX_EPOCH).ok()
						})
						.map_or(0, |d| d.as_millis() as u64);
				}
				known.insert(content);
				orphans.insert(
					content,
					SavedFile {
						content_id: content,
						content_type: mime.into(),
						size,
					},
				);
			}
		}
		valid.extend(orphans.into_values());
	}
	if let Some(incoming) = candidate {
		for item in incoming.files {
			if known.contains(&item.content_id) {
				continue;
			}
			let Ok(target) = item.target() else {
				continue;
			};
			let hit = {
				let mut cache = proxy.cache.lock().await;
				if cache.generation != generation {
					return Err(io::Error::other("Media cache cleared"));
				}
				cache.get(cache_key(&target.url))
			};
			let Some(hit) = hit else {
				continue;
			};
			if hit.body.is_empty() {
				continue;
			}
			let Ok((_, mime)) = media_format(
				target.fetcher,
				hit.content_type.as_deref(),
				&item.content_type,
			) else {
				continue;
			};
			super::create_folder(&dir).await?;
			let path = dir.join(item.content_id.to_string());
			let temp = dir.join(format!("{}.part", uuid::Uuid::new_v4()));
			let result = async {
				fs::write(&temp, &hit.body).await?;
				fs::rename(&temp, &path).await
			}
			.await;
			if let Err(e) = result {
				let _ = fs::remove_file(temp).await;
				return Err(e);
			}
			known.insert(item.content_id);
			valid.push(SavedFile {
				content_id: item.content_id,
				content_type: mime.into(),
				size: hit.body.len() as u64,
			});
		}
	}
	let restored = valid.len() - before;
	if restored > 0 {
		// Keep expected sizes for damaged items so a later scan cannot
		// reinterpret them as unindexed originals. Listing filters these out.
		missing.retain(|id, _| !known.contains(id));
		saved.partial |= !missing.is_empty();
		valid.extend(missing.into_values());
		saved.files = valid;
		commit(&dir, &saved).await?;
	}
	Ok(restored)
}

#[tauri::command]
pub async fn restore_cached_albums(
	app: AppHandle,
	profile_id: u64,
	candidates: Vec<IncomingAlbum>,
	deleted: HashSet<String>,
) -> Result<Report, AppError> {
	let _guard = WRITER.lock().await;
	let proxy = app.state::<MediaProxy>();
	let generation = proxy.cache.lock().await.generation;
	let root = account_dir(&app, profile_id)?;
	let mut work = BTreeMap::new();
	for key in folders(&root).await.map_err(io_error)? {
		work.insert(key, None);
	}
	for album in candidates {
		work.insert((album.owner_id, album.album_id), Some(album));
	}
	let mut restored = 0;
	let mut failed = 0;

	for ((owner, id), candidate) in work {
		if owner == profile_id || deleted.contains(&format!("{owner}-{id}")) {
			continue;
		}
		account_dir(&app, profile_id)?;
		match recover_folder(&root, owner, id, candidate, &proxy, generation)
			.await
		{
			Ok(n) => restored += n,
			Err(_) => failed += 1,
		}
	}
	let albums = list(&root).await.map_err(io_error)?;
	account_dir(&app, profile_id)?;
	Ok(Report {
		albums,
		restored,
		failed,
	})
}

#[cfg(test)]
mod tests {
	use super::super::IncomingFile;
	use super::*;
	use crate::media::cache::CachedMedia;

	fn png() -> Vec<u8> {
		let mut bytes = Vec::new();
		image::DynamicImage::new_rgb8(2, 2)
			.write_to(
				&mut std::io::Cursor::new(&mut bytes),
				image::ImageFormat::Png,
			)
			.unwrap();
		bytes
	}

	#[tokio::test]
	async fn rebuilds_a_broken_index_only_from_complete_originals() {
		let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
		let dir = folder(&root, 7, 901);
		fs::create_dir_all(&dir).await.unwrap();
		let photo = png();
		let movie = include_bytes!("../../video/fixtures/faststart.mp4");
		fs::write(dir.join("album.json"), b"{").await.unwrap();
		fs::write(dir.join("1"), &photo).await.unwrap();
		fs::write(dir.join("2"), movie).await.unwrap();
		fs::write(dir.join("3"), &photo[..photo.len() - 1])
			.await
			.unwrap();
		fs::write(dir.join("4"), &movie[..movie.len() / 2])
			.await
			.unwrap();
		fs::write(dir.join("5.part"), &photo).await.unwrap();
		fs::write(dir.join("6"), b"not a media file").await.unwrap();
		#[cfg(unix)]
		std::os::unix::fs::symlink(dir.join("1"), dir.join("7")).unwrap();
		let proxy = MediaProxy::default();
		assert!(list(&root).await.unwrap().is_empty());
		assert_eq!(
			recover_folder(&root, 7, 901, None, &proxy, 0)
				.await
				.unwrap(),
			2
		);
		let albums = list(&root).await.unwrap();
		assert_eq!(albums.len(), 1);
		let album = &albums[0];
		assert!(album.partial);
		assert_eq!(album.files[0].content_type, "image/png");
		assert_eq!(album.files[1].content_type, "video/mp4");
		assert_eq!(
			recover_folder(&root, 7, 901, None, &proxy, 0)
				.await
				.unwrap(),
			0
		);
		fs::remove_dir_all(&root).await.unwrap();
	}

	#[tokio::test]
	async fn merges_pending_files_without_duplicating_or_trusting_short_files()
	{
		let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
		let dir = folder(&root, 7, 901);
		fs::create_dir_all(&dir).await.unwrap();
		let data = png();
		for id in ["1", "2", "3"] {
			fs::write(dir.join(id), &data).await.unwrap();
		}
		let item = |content_id, size| SavedFile {
			content_id,
			size,
			content_type: "image/png".into(),
		};
		let size = data.len() as u64;
		let mut album = SavedAlbum {
			owner_id: 7,
			album_id: 901,
			timestamp: 123,
			name: Some("Trip".into()),
			partial: false,
			files: vec![item(1, size)],
		};
		commit(&dir, &album).await.unwrap();
		album.files.extend([item(2, size), item(3, size + 1)]);
		fs::write(
			dir.join("pending.json"),
			serde_json::to_vec(&album).unwrap(),
		)
		.await
		.unwrap();
		let proxy = MediaProxy::default();
		assert_eq!(
			recover_folder(&root, 7, 901, None, &proxy, 0)
				.await
				.unwrap(),
			1
		);
		let albums = list(&root).await.unwrap();
		assert_eq!(albums[0].files.len(), 2);
		assert_eq!(albums[0].name.as_deref(), Some("Trip"));
		assert_eq!(
			recover_folder(&root, 7, 901, None, &proxy, 0)
				.await
				.unwrap(),
			0
		);
		fs::remove_dir_all(&root).await.unwrap();
	}

	#[tokio::test]
	async fn only_eligible_cache_hits_are_saved_and_urls_stay_in_memory() {
		let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
		let proxy = MediaProxy::default();
		let url = "https://cdn.cloudfront.net/a?Signature=one";
		let photo = png();
		proxy.cache.lock().await.put(
			cache_key(url),
			CachedMedia {
				content_type: Some("image/png".into()),
				body: grindr::Bytes::from(photo.clone()),
			},
		);
		let item = |content_id, remaining_views, processing| IncomingFile {
			content_id,
			remaining_views,
			processing,
			content_type: "image/png".into(),
			url: url.replace("=one", "=two"),
		};
		let mut missing = item(4, None, false);
		missing.url = "https://example.invalid/missing".into();
		let candidate = IncomingAlbum {
			owner_id: 7,
			album_id: 901,
			name: None,
			timestamp: 123,
			files: vec![
				item(1, Some(-1), false),
				item(2, Some(1), false),
				item(3, None, true),
				missing,
			],
		};
		assert_eq!(
			recover_folder(&root, 7, 901, Some(candidate), &proxy, 0)
				.await
				.unwrap(),
			1
		);
		let dir = folder(&root, 7, 901);
		assert_eq!(fs::read(dir.join("1")).await.unwrap(), photo);
		assert!(!fs::read_to_string(dir.join("album.json"))
			.await
			.unwrap()
			.contains("Signature"));
		assert_eq!(list(&root).await.unwrap()[0].files.len(), 1);
		fs::remove_dir_all(&root).await.unwrap();
	}
}
