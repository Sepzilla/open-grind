// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { invoke, loadAlbumSlides, openAlbumLightbox } = vi.hoisted(() => ({
	invoke: vi.fn(),
	loadAlbumSlides: vi.fn(),
	openAlbumLightbox: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", async (original) => ({
	...(await original<typeof import("@tauri-apps/api/core")>()),
	invoke,
}));
vi.mock("#lib/components/album/album-lightbox.ts", () => ({
	loadAlbumSlides,
	openAlbumLightbox,
}));
vi.mock("../../conversation-state.svelte", () => ({
	getConversationState: () => () => ({
		ourProfileId: 1,
		profile: { profileId: 2 },
		send: vi.fn(),
		clearReplyTo: vi.fn(),
	}),
}));

import { clearAccountCaches } from "#lib/api/account-caches.ts";
import { apiResponseMessageSchema } from "#lib/model/messaging/messages.ts";
import { runningOn } from "#lib/test/platform.ts";
import SavedPage from "../../../../(navbar)/settings/(subpage)/saved-albums/+page.svelte";
import Message from "./Message.svelte";

const saved = {
	albumId: 7,
	ownerId: 2,
	name: "Trip",
	timestamp: 1700000000000,
	files: [
		{ contentId: 3, contentType: "image/jpeg", size: 100 },
		{ contentId: 4, contentType: "video/mp4", size: 700 },
	],
};
beforeEach(() => {
	runningOn("android");
	vi.stubGlobal("isTauri", true);
	localStorage.clear();
	invoke.mockResolvedValue([saved]);
	openAlbumLightbox.mockResolvedValue(undefined);
});
afterEach(() => {
	cleanup();
	clearAccountCaches();
	vi.resetAllMocks();
	vi.unstubAllGlobals();
});

function locked(type = "Album", albumId = 7) {
	const message = apiResponseMessageSchema.parse({
		messageId: "album",
		conversationId: "1:2",
		senderId: 2,
		timestamp: 1700000000000,
		type,
		body: {
			albumId,
			hasPhoto: true,
			hasVideo: true,
			ownerProfileId: 2,
			hasUnseenContent: false,
			expiresAt: null,
			isViewable: false,
			coverUrl: null,
		},
	});
	return render(Message, {
		props: {
			message,
			isOut: false,
			isRead: null,
			indexInStack: 0,
			stackLength: 1,
		},
	});
}

async function openSaved() {
	const button = await screen.findByRole("button", {
		name: /Open saved copy/,
	});
	await fireEvent.click(button, { detail: 0 });
	expect(loadAlbumSlides).not.toHaveBeenCalled();
	expect(openAlbumLightbox).toHaveBeenCalledWith(
		expect.objectContaining({
			local: true,
			downloadable: false,
			onreply: undefined,
			onreact: undefined,
			slides: [
				expect.objectContaining({
					url: "ogmedia://localhost/s1_2_7_3",
				}),
				expect.objectContaining({
					url: "ogmedia://localhost/s1_2_7_4",
				}),
			],
		}),
	);
}

it("opens a saved copy from a locked chat with no remote album lookup", async () => {
	locked();
	await openSaved();
	expect(invoke).toHaveBeenCalledWith("list_saved_albums", { profileId: 1 });
});

it("keeps a locked chat locked when there is no matching copy", async () => {
	const { container } = locked("Album", 8);
	await vi.waitFor(() => expect(invoke).toHaveBeenCalled());
	expect(
		container.querySelector('[data-slot="locked-album"]'),
	).not.toBeNull();
	expect(
		screen.queryByRole("button", { name: /Open saved copy/ }),
	).toBeNull();
});

it("does not attach a copy to a time-limited message", () => {
	const { container } = locked("ExpiringAlbumV2");
	expect(
		container.querySelector('[data-slot="locked-album"]'),
	).not.toBeNull();
	expect(invoke).not.toHaveBeenCalled();
});

it("opens offline from the library and deletes only after confirmation", async () => {
	render(SavedPage, { props: { data: { ourProfileId: 1 }, params: {} } });
	await openSaved();
	await fireEvent.click(
		screen.getByRole("button", { name: /Delete saved copy/ }),
	);
	expect(invoke).not.toHaveBeenCalledWith(
		"delete_saved_album",
		expect.anything(),
	);
	await fireEvent.click(
		await screen.findByRole("button", { name: "Delete" }),
	);
	expect(invoke).toHaveBeenCalledWith("delete_saved_album", {
		profileId: 1,
		ownerId: 2,
		albumId: 7,
	});
	expect(
		await screen.findByText("Albums saved from chats will appear here."),
	).toBeTruthy();
});

it("restores an empty library and immediately opens the recovered copy offline", async () => {
	invoke
		.mockResolvedValueOnce([])
		.mockResolvedValueOnce({ albums: [saved], restored: 2, failed: 0 })
		.mockResolvedValueOnce({ albums: [saved], restored: 0, failed: 0 });
	render(SavedPage, { props: { data: { ourProfileId: 1 }, params: {} } });
	await screen.findByText("Albums saved from chats will appear here.");
	const button = screen.getByRole("button", {
		name: "Restore cached albums",
	});
	await fireEvent.click(button);
	expect(await screen.findByText("Restored 2 items.")).toBeTruthy();
	await openSaved();
	await fireEvent.click(button);
	expect(
		await screen.findByText("No additional cached items found."),
	).toBeTruthy();
	expect(
		screen.getAllByRole("button", { name: /Open saved copy/ }),
	).toHaveLength(1);
});
