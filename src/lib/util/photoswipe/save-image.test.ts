import { expect, it, vi } from "vitest";
import type PhotoSwipeLightbox from "photoswipe/lightbox";

import { applyPhotoSwipeSaveImage } from "./save-image";

const { invoke } = vi.hoisted(() => ({
	invoke: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("#lib/platform/os.ts", () => ({ currentPlatform: () => "android" }));

it("saves the loaded photo at the current slide and hides the action on protected slides", async () => {
	const events = new Map<string, () => void>();
	const element = document.createElement("button");
	const pswp = {
		currIndex: 0,
		currSlide: {
			content: { state: "loading" },
			data: { src: "http://ogmedia.localhost/ifirst" },
		},
		on: (event: string, handler: () => void) => events.set(event, handler),
		ui: {
			registerElement: ({
				onInit,
			}: {
				onInit: (...args: unknown[]) => void;
			}) => onInit(element, pswp),
		},
	};
	const lightbox = { on: pswp.on, pswp } as unknown as PhotoSwipeLightbox;
	applyPhotoSwipeSaveImage({ lightbox, canSave: (index) => index !== 2 });
	events.get("uiRegister")?.();

	expect(element.disabled).toBe(true);
	pswp.currSlide.content.state = "loaded";
	events.get("loadComplete")?.();
	expect(element.disabled).toBe(false);

	pswp.currIndex = 1;
	pswp.currSlide.data.src = "http://ogmedia.localhost/isecond";
	events.get("change")?.();
	element.click();
	await vi.waitFor(() =>
		expect(invoke).toHaveBeenCalledExactlyOnceWith("save_viewer_photo", {
			path: "/isecond",
		}),
	);

	pswp.currIndex = 2;
	events.get("change")?.();
	expect(element.style.display).toBe("none");
	element.click();
	expect(invoke).toHaveBeenCalledTimes(1);
});
