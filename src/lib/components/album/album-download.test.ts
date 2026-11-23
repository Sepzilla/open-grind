import { expect, it, vi } from "vitest";
import type PhotoSwipeLightbox from "photoswipe/lightbox";

import { applyAlbumDownload } from "./album-download";
import type { AlbumSlide } from "./album-lightbox";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("#lib/platform/os.ts", () => ({ currentPlatform: () => "android" }));

function slide(
	taggedPath: string,
	options: Partial<AlbumSlide> = {},
): AlbumSlide {
	return {
		contentId: 1,
		contentType: "image/jpeg",
		url: `http://ogmedia.localhost/${taggedPath}`,
		coverUrl: null,
		thumbUrl: "https://example.invalid/thumb",
		processing: false,
		statusId: 1,
		rejectionId: null,
		...options,
	};
}

function register(slides: AlbumSlide[]) {
	const button = document.createElement("button");
	const registerElement =
		vi.fn<
			(options: {
				onClick: (event: MouseEvent, element: HTMLElement) => void;
			}) => void
		>();
	const lightbox = {
		on: (_event: string, handler: () => void) => handler(),
		pswp: { ui: { registerElement } },
	} as unknown as PhotoSwipeLightbox;
	applyAlbumDownload({
		lightbox,
		albumId: 42,
		slides,
		items: slides.map(({ url }) => ({ src: url })),
	});
	return { button, registerElement };
}

it("downloads a photo and a video in order while skipping limited and processing items", async () => {
	invoke.mockResolvedValueOnce(undefined);
	const { button, registerElement } = register([
		slide("iphoto"),
		slide("vvideo", { contentType: "video/mp4" }),
		slide("vlimited", { contentType: "video/mp4", remainingViews: 1 }),
		slide("vplayed", {
			contentType: "video/mp4",
			url: "",
			remainingViews: 0,
		}),
		slide("ipending", { processing: true }),
	]);
	const onClick = registerElement.mock.calls[0]![0].onClick;
	onClick(new MouseEvent("click"), button);
	expect(button.disabled).toBe(true);
	onClick(new MouseEvent("click"), button);
	expect(invoke).toHaveBeenCalledExactlyOnceWith("download_album", {
		albumId: 42,
		files: [
			{ path: "/iphoto", contentType: "image/jpeg" },
			{ path: "/vvideo", contentType: "video/mp4" },
		],
	});
	await vi.waitFor(() => expect(button.disabled).toBe(false));
});

it("keeps the album download action hidden when there are no downloadable files", () => {
	const { registerElement } = register([
		slide("vlimited", { contentType: "video/mp4", remainingViews: 2 }),
	]);

	expect(registerElement).not.toHaveBeenCalled();
});
