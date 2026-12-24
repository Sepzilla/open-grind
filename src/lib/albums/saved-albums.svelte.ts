import { convertFileSrc, invoke, isTauri } from "@tauri-apps/api/core";
import { SvelteMap } from "svelte/reactivity";

import { accountScoped } from "#lib/api/account-caches.ts";
import { getAlbumContent } from "#lib/api/messaging/albums.ts";
import { getConversationMessages } from "#lib/api/messaging/messages.ts";
import { SeenMessages } from "#lib/chat/seen-messages.ts";
import {
	canDownloadAlbumSlide,
	isIndefiniteAlbum,
} from "#lib/components/album/album-download.ts";
import type { AlbumSlide } from "#lib/components/album/album-lightbox.ts";
import type { Conversation } from "#lib/model/messaging/conversations.ts";
import type { ApiResponseMessage } from "#lib/model/messaging/messages.ts";

export type SavedAlbum = {
	ownerId: number;
	albumId: number;
	name: string | null;
	timestamp: number;
	files: { contentId: number; contentType: string; size: number }[];
};

export function savedSlides(
	profileId: number,
	album: SavedAlbum,
): AlbumSlide[] {
	return album.files.map(({ contentId, contentType }) => {
		const url = convertFileSrc(
			`s${profileId}_${album.ownerId}_${album.albumId}_${contentId}`,
			"ogmedia",
		);
		return {
			contentId,
			contentType,
			url,
			thumbUrl: url,
			coverUrl: null,
			processing: false,
			statusId: 1,
			rejectionId: null,
		};
	});
}

const keyOf = (ownerId: number, albumId: number) => `${ownerId}-${albumId}`;

export class SavedAlbums {
	readonly profileId: number;
	#prefix: string;
	#entries = new SvelteMap<string, SavedAlbum>();
	#loaded?: Promise<void>;
	#destroyed = false;
	#scanned = new SeenMessages({ capacity: 100 });
	#jobs = new SvelteMap<string, () => Promise<void>>();
	#failed = new SvelteMap<string, () => Promise<void>>();
	#running = false;
	enabled = $state(false);
	loadFailed = $state(false);
	loaded = $state(false);
	albums = $derived(
		[...this.#entries.values()].sort((a, b) => b.timestamp - a.timestamp),
	);
	pending = $derived(this.#jobs.size);
	failed = $derived(this.#failed.size);

	constructor(profileId: number) {
		this.profileId = profileId;
		this.#prefix = `saved-albums:${profileId}:`;
		if (__DEMO__ || !isTauri()) return;
		try {
			this.enabled =
				localStorage.getItem(this.#prefix + "enabled") !== "false";
		} catch {
			// If the preference is unavailable, keep chat usable with auto-save off.
			this.enabled = false;
		}
	}

	setEnabled(enabled: boolean) {
		localStorage.setItem(this.#prefix + "enabled", String(enabled));
		this.enabled = enabled;
		if (!enabled) {
			this.#jobs.clear();
			this.#failed.clear();
		}
	}

	load(): Promise<void> {
		if (__DEMO__ || !isTauri() || this.#destroyed) return Promise.resolve();
		return (this.#loaded ??= invoke<SavedAlbum[]>("list_saved_albums", {
			profileId: this.profileId,
		})
			.then((albums) => {
				if (this.#destroyed) return;
				for (const album of albums)
					this.#entries.set(
						keyOf(album.ownerId, album.albumId),
						album,
					);
				this.loaded = true;
				this.loadFailed = false;
			})
			.catch(() => {
				this.loadFailed = true;
				this.#loaded = undefined;
			}));
	}

	find(ownerId: number, albumId: number) {
		return this.#entries.get(keyOf(ownerId, albumId));
	}

	async remove(album: SavedAlbum) {
		const { ownerId, albumId } = album;
		const key = keyOf(ownerId, albumId);
		// Loading the same chat history must not undo a deletion.
		const previous = localStorage.getItem(this.#prefix + key);
		localStorage.setItem(
			this.#prefix + key,
			String(Math.max(Date.now(), album.timestamp)),
		);
		try {
			await invoke("delete_saved_album", {
				profileId: this.profileId,
				ownerId,
				albumId,
			});
			this.#entries.delete(key);
			this.#failed.delete(key);
		} catch (error) {
			if (previous === null) localStorage.removeItem(this.#prefix + key);
			else localStorage.setItem(this.#prefix + key, previous);
			throw error;
		}
	}

	unread(entries: Conversation[]) {
		if (!this.enabled) return;
		for (const { data } of entries) {
			if (!data.unreadCount || data.preview?.type !== "Album") continue;
			const { conversationId, lastActivityTimestamp } = data;
			const key = `inbox:${conversationId}:${lastActivityTimestamp}`;
			if (this.#scanned.has(key)) continue;
			this.#enqueue(key, async () => {
				const { messages } = await getConversationMessages({
					conversationId,
				});
				this.receive(messages);
				this.#scanned.mark(key);
			});
		}
	}

	receive(messages: ApiResponseMessage[]) {
		if (!this.enabled || this.#destroyed) return;
		for (const message of messages) {
			if (
				message.type !== "Album" ||
				message.unsent ||
				message.senderId === this.profileId
			)
				continue;
			const { body, timestamp, senderId: ownerId } = message;
			if (
				!body.isViewable ||
				!isIndefiniteAlbum(body) ||
				(body.ownerProfileId !== null &&
					body.ownerProfileId !== ownerId)
			)
				continue;
			const { albumId } = body;
			const key = keyOf(ownerId, albumId);
			this.#enqueue(key, () => this.#save(ownerId, albumId, timestamp));
		}
	}

	async #save(ownerId: number, albumId: number, timestamp: number) {
		const key = keyOf(ownerId, albumId);
		await this.load();
		if (!this.enabled || this.#destroyed) return;
		if (!this.loaded) throw new Error("Saved albums unavailable");
		if (
			(this.find(ownerId, albumId)?.timestamp ?? -1) >= timestamp ||
			this.#deleted(key, timestamp)
		)
			return;
		const album = await getAlbumContent(albumId);
		if (
			!this.enabled ||
			this.#destroyed ||
			!album.albumViewable ||
			album.albumId !== albumId ||
			album.profileId !== ownerId ||
			this.#deleted(key, timestamp)
		)
			return;
		const files = album.content
			.filter(canDownloadAlbumSlide)
			.map(
				({
					contentId,
					contentType,
					url,
					processing,
					remainingViews,
				}) => ({
					contentId,
					contentType,
					url,
					processing,
					remainingViews,
				}),
			);
		if (!files.length) return;
		const saved = await invoke<SavedAlbum>("save_local_album", {
			profileId: this.profileId,
			album: {
				albumId,
				ownerId,
				name: album.albumName,
				timestamp,
				files,
			},
		});
		if (!this.#destroyed && !this.#deleted(key, timestamp))
			this.#entries.set(key, saved);
	}

	#deleted(key: string, timestamp: number) {
		return (
			Number(localStorage.getItem(this.#prefix + key) ?? -1) >= timestamp
		);
	}

	retry() {
		if (this.loadFailed) void this.load();
		for (const [key, job] of [...this.#failed]) this.#enqueue(key, job);
	}

	#enqueue(key: string, job: () => Promise<void>) {
		if (this.#destroyed || !this.enabled || this.#jobs.has(key)) return;
		this.#failed.delete(key);
		this.#jobs.set(key, job);
		if (!this.#running) void this.#drain();
	}

	async #drain() {
		this.#running = true;
		for (const [key, job] of this.#jobs) {
			try {
				await job();
			} catch {
				if (this.enabled && !this.#destroyed)
					this.#failed.set(key, job);
			}
			this.#jobs.delete(key);
		}
		this.#running = false;
	}

	destroy() {
		this.#destroyed = true;
		this.#entries.clear();
		this.#jobs.clear();
		this.#failed.clear();
	}
}

export const savedAlbumsFor = accountScoped(
	(profileId) => new SavedAlbums(profileId),
);
