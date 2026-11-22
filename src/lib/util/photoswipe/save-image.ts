import { invoke } from "@tauri-apps/api/core";
import type PhotoSwipeLightbox from "photoswipe/lightbox";

import { showErrorToast } from "#lib/api/error-toast.ts";
import { t } from "#lib/i18n/index.ts";
import { currentPlatform } from "#lib/platform/os.ts";
import { isProxiedMediaUrl } from "#lib/util/media.ts";

export function applyPhotoSwipeSaveImage({
	lightbox,
	canSave = () => true,
}: {
	lightbox: PhotoSwipeLightbox;
	canSave?: (index: number) => boolean;
}): void {
	lightbox.on("uiRegister", () => {
		if (currentPlatform() !== "android") return;
		lightbox.pswp?.ui?.registerElement({
			name: "save-image",
			order: 15,
			isButton: true,
			title: t("media.lightbox.saveImage"),
			html: '<svg aria-hidden="true" class="pswp__icn" viewBox="0 0 32 32" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 6v14m-5-5 5 5 5-5M7 22v4h18v-4"/></svg>',
			onInit: (element, pswp) => {
				if (!(element instanceof HTMLButtonElement)) return;
				let saving = false;
				const currentPhoto = () => {
					const slide = pswp.currSlide;
					const src = slide?.data.src;
					if (!src || !canSave(pswp.currIndex)) return null;
					const url = new URL(src, document.baseURI);
					return isProxiedMediaUrl(url) ? url.pathname : null;
				};
				const refresh = () => {
					element.style.display =
						currentPhoto() === null ? "none" : "";
					element.disabled =
						saving || pswp.currSlide?.content.state !== "loaded";
				};
				pswp.on("change", refresh);
				pswp.on("loadComplete", refresh);
				element.onclick = async () => {
					const path = currentPhoto();
					if (path === null || element.disabled) return;
					saving = true;
					refresh();
					try {
						await invoke("save_viewer_photo", { path });
					} catch (error) {
						showErrorToast({
							label: t("media.lightbox.errors.saveFailed"),
							error,
						});
					} finally {
						saving = false;
						refresh();
					}
				};
				refresh();
			},
		});
	});
}
