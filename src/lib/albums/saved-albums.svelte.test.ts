import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { invoke, getAlbumContent, getConversationMessages } = vi.hoisted(() => ({
	invoke: vi.fn(),
	getAlbumContent: vi.fn(),
	getConversationMessages: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", async (original) => ({
	...(await original<typeof import("@tauri-apps/api/core")>()),
	invoke,
}));
vi.mock("#lib/api/messaging/albums.ts", () => ({ getAlbumContent }));
vi.mock("#lib/api/messaging/messages.ts", () => ({ getConversationMessages }));

import {
	conversation,
	deferred,
	fromPeer,
} from "#lib/chat/conversations-test-helpers.ts";
import { apiResponseMessageSchema } from "#lib/model/messaging/messages.ts";
import { SavedAlbums, savedSlides } from "./saved-albums.svelte";

function share(
	body: Record<string, unknown> = {},
	overrides: Record<string, unknown> = {},
) {
	return apiResponseMessageSchema.parse({
		...fromPeer("1:2", 1000),
		type: "Album",
		body: {
			albumId: 7,
			ownerProfileId: 2,
			hasPhoto: true,
			hasVideo: true,
			hasUnseenContent: true,
			coverUrl: null,
			isViewable: true,
			expiresAt: null,
			...body,
		},
		...overrides,
	});
}
const photo = {
	contentId: 1,
	contentType: "image/jpeg",
	url: "https://example.invalid/a",
	processing: false,
};
const video = {
	...photo,
	contentId: 2,
	contentType: "video/mp4",
	remainingViews: -1,
};
const response = {
	albumId: 7,
	profileId: 2,
	albumName: "Trip",
	albumViewable: true,
	content: [photo, video],
};
const saved = {
	albumId: 7,
	ownerId: 2,
	timestamp: 1000,
	name: "Trip",
	files: [photo, video].map(({ contentId, contentType }) => ({
		contentId,
		contentType,
		size: 15,
	})),
};

beforeEach(() => {
	vi.stubGlobal("isTauri", true);
	localStorage.clear();
	getAlbumContent.mockResolvedValue(response);
	invoke.mockImplementation((command: string) =>
		Promise.resolve(command === "list_saved_albums" ? [] : saved),
	);
});
afterEach(() => {
	vi.resetAllMocks();
	vi.unstubAllGlobals();
});

it("saves an incoming share once, skipping processing and limited items", async () => {
	const library = new SavedAlbums(1);
	getAlbumContent.mockResolvedValue({
		...response,
		content: [
			photo,
			{ ...photo, processing: true },
			video,
			{ ...video, remainingViews: 0 },
			{ ...video, remainingViews: 3 },
		],
	});
	library.receive([share(), share()]);
	await vi.waitFor(() => expect(library.pending).toBe(0));
	expect(invoke).toHaveBeenCalledWith("save_local_album", {
		profileId: 1,
		album: {
			albumId: 7,
			ownerId: 2,
			name: "Trip",
			timestamp: 1000,
			files: [photo, video],
		},
	});
	expect(library.find(2, 7)).toEqual(saved);
	library.receive([share()]);
	await vi.waitFor(() => expect(library.pending).toBe(0));
	expect(getAlbumContent).toHaveBeenCalledOnce();
	expect(savedSlides(1, saved).map((s) => s.url)).toEqual([
		"ogmedia://localhost/s1_2_7_1",
		"ogmedia://localhost/s1_2_7_2",
	]);
});

it("ignores unsent, outgoing, mismatched, locked and expiring messages without fetching", () => {
	const library = new SavedAlbums(1);
	library.receive([
		share({}, { unsent: true }),
		share({}, { senderId: 1 }),
		share({ ownerProfileId: 3 }),
		share({ isViewable: false }),
		share({ expiresAt: 1200 }),
		share({ viewableUntil: 1500 }),
		share({ expirationType: "ONCE" }),
		share({}, { type: "ExpiringAlbum" }),
		share({}, { type: "ExpiringAlbumV2" }),
	]);
	expect(library.pending).toBe(0);
	expect(invoke).not.toHaveBeenCalled();
	expect(getAlbumContent).not.toHaveBeenCalled();
});

it("respects a fresh denial and a different owner in the content response", async () => {
	const library = new SavedAlbums(1);
	getAlbumContent
		.mockResolvedValueOnce({ ...response, albumViewable: false })
		.mockResolvedValueOnce({ ...response, profileId: 3 });
	for (let i = 0; i < 2; i++) {
		library.receive([share()]);
		await vi.waitFor(() => expect(library.pending).toBe(0));
	}
	expect(getAlbumContent).toHaveBeenCalledTimes(2);
	expect(invoke).toHaveBeenCalledExactlyOnceWith("list_saved_albums", {
		profileId: 1,
	});
});

it("scans unread album previews without marking the chat read", async () => {
	const library = new SavedAlbums(1);
	getConversationMessages.mockResolvedValue({ messages: [share()] });
	const entries = [
		conversation("1:2", 1000, {
			unreadCount: 1,
			preview: { type: "Album" },
		}),
	];
	library.unread(entries);
	await vi.waitFor(() => expect(library.albums).toEqual([saved]));
	library.unread(entries);
	expect(getConversationMessages).toHaveBeenCalledExactlyOnceWith({
		conversationId: "1:2",
	});
	expect(entries[0]?.data.unreadCount).toBe(1);
});

it("restores a local library, deletes a copy and does not recreate it on history reload", async () => {
	invoke.mockResolvedValueOnce([saved]);
	const library = new SavedAlbums(1);
	await library.load();
	expect(library.albums).toEqual([saved]);
	await library.remove(saved);
	expect(invoke).toHaveBeenCalledWith("delete_saved_album", {
		profileId: 1,
		ownerId: 2,
		albumId: 7,
	});
	expect(library.albums).toEqual([]);
	const reopened = new SavedAlbums(1);
	reopened.receive([share()]);
	await vi.waitFor(() => expect(reopened.pending).toBe(0));
	expect(getAlbumContent).not.toHaveBeenCalled();
});

it("retries failed transfers and keeps the auto-save preference separate per profile", async () => {
	const library = new SavedAlbums(1);
	invoke
		.mockResolvedValueOnce([])
		.mockRejectedValueOnce(new Error("offline"));
	library.receive([share()]);
	await vi.waitFor(() => expect(library.failed).toBe(1));
	library.retry();
	await vi.waitFor(() => expect(library.albums).toEqual([saved]));
	library.setEnabled(false);
	expect(new SavedAlbums(1).enabled).toBe(false);
	expect(new SavedAlbums(3).enabled).toBe(true);
	expect(library.albums).toEqual([saved]);
});

it("drops pending work after switching accounts", async () => {
	const library = new SavedAlbums(1);
	const pending = deferred<typeof response>();
	getAlbumContent.mockReturnValueOnce(pending.promise);
	library.receive([share()]);
	await vi.waitFor(() => expect(getAlbumContent).toHaveBeenCalled());
	library.destroy();
	pending.resolve(response);
	await pending.promise;
	expect(invoke).toHaveBeenCalledOnce();
	expect(library.albums).toEqual([]);
});

it("keeps a received album queued for retry if the library cannot be read", async () => {
	const library = new SavedAlbums(1);
	invoke.mockRejectedValueOnce(new Error("unavailable"));
	library.receive([share()]);
	await vi.waitFor(() => expect(library.failed).toBe(1));
	expect(library.loadFailed).toBe(true);
	library.retry();
	await vi.waitFor(() => expect(library.albums).toEqual([saved]));
});

const viewed = {
	...response,
	hasUnseenContent: false,
	sharedCount: 1,
	createdAt: "2026-01-01T00:00:00",
	updatedAt: "2026-01-01T00:00:00",
	content: [
		photo,
		video,
		{ ...video, contentId: 3, remainingViews: 1 },
		{ ...photo, contentId: 4, processing: true },
	].map((item) => ({
		...item,
		thumbUrl: item.url,
		coverUrl: null,
		statusId: 1,
		rejectionId: null,
	})),
};

it("restores eligible viewed items locally with auto-save off and respects account deletions", async () => {
	const library = new SavedAlbums(1);
	library.setEnabled(false);
	library.remember(viewed, 2, 1000);
	library.remember({ ...viewed, albumId: 8 }, 2, 1000);
	library.remember({ ...viewed, albumId: 9, albumViewable: false }, 2, 1000);
	library.remember({ ...viewed, albumId: 10 }, 3, 1000);
	localStorage.setItem("saved-albums:1:2-8", "1010");
	localStorage.setItem("saved-albums:3:2-7", "1010");
	invoke
		.mockResolvedValueOnce([])
		.mockResolvedValueOnce({ albums: [saved], restored: 2, failed: 0 });
	await library.restore();
	expect(invoke).toHaveBeenLastCalledWith("restore_cached_albums", {
		profileId: 1,
		deleted: ["2-8"],
		candidates: [
			{
				ownerId: 2,
				albumId: 7,
				name: "Trip",
				timestamp: 1000,
				files: [photo, video],
			},
		],
	});
	expect(library.albums).toEqual([saved]);
	expect(library.recovery).toEqual({ restored: 2, failed: 0 });
	expect(getAlbumContent).not.toHaveBeenCalled();
	expect(getConversationMessages).not.toHaveBeenCalled();
});

it("does not replace the library on a failed scan and permits a retry", async () => {
	const library = new SavedAlbums(1);
	invoke
		.mockResolvedValueOnce([saved])
		.mockRejectedValueOnce(new Error("disk"))
		.mockResolvedValueOnce({ albums: [saved], restored: 0, failed: 0 });
	await expect(library.restore()).rejects.toThrow("disk");
	expect(library.restoring).toBe(false);
	expect(library.albums).toEqual([saved]);
	await library.restore();
	expect(library.recovery).toEqual({ restored: 0, failed: 0 });
});

it("runs one scan at a time and discards results after logout", async () => {
	const library = new SavedAlbums(1);
	const pending = deferred<{
		albums: (typeof saved)[];
		restored: number;
		failed: number;
	}>();
	invoke.mockResolvedValueOnce([]).mockReturnValueOnce(pending.promise);
	await library.load();
	const scan = library.restore();
	await library.restore();
	expect(invoke).toHaveBeenCalledTimes(2);
	library.destroy();
	pending.resolve({ albums: [saved], restored: 2, failed: 0 });
	await scan;
	expect(library.albums).toEqual([]);
	expect(library.recovery).toBeNull();
});

it("lets auto-save finish a recovered subset on the next eligible share", async () => {
	const library = new SavedAlbums(1);
	invoke.mockResolvedValueOnce([
		{ ...saved, files: saved.files.slice(0, 1), partial: true },
	]);
	library.receive([share()]);
	await vi.waitFor(() => expect(library.albums).toEqual([saved]));
	expect(getAlbumContent).toHaveBeenCalledWith(7);
});
