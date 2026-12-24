import { invoke } from "@tauri-apps/api/core";
import type PhotoSwipeLightbox from "photoswipe/lightbox";

import { showErrorToast } from "#lib/api/error-toast.ts";
import { t } from "#lib/i18n/index.ts";
import { mediaFileKindOf } from "#lib/platform/media-file.ts";
import { currentPlatform } from "#lib/platform/os.ts";
import { isProxiedMediaUrl } from "#lib/util/media.ts";
import type { AlbumMessage } from "#lib/model/messaging/messages.ts";
import type { LightboxItem } from "#lib/util/photoswipe/index.ts";
import type { AlbumSlide } from "./album-lightbox";

export function isIndefiniteAlbum(message: AlbumMessage["body"]) {
	return (
		message.expiresAt === null &&
		(message.viewableUntil === null ||
			message.viewableUntil === undefined) &&
		(message.expirationType === undefined ||
			message.expirationType === "INDEFINITE")
	);
}

export function canDownloadAlbumSlide(
	slide: AlbumSlide | undefined,
): slide is AlbumSlide {
	return (
		slide !== undefined &&
		!slide.processing &&
		slide.url !== "" &&
		mediaFileKindOf(slide.contentType) !== "unsupported" &&
		(slide.remainingViews === undefined || slide.remainingViews === -1)
	);
}

export function applyAlbumDownload({
	lightbox,
	albumId,
	slides,
	items,
}: {
	lightbox: PhotoSwipeLightbox;
	albumId: number;
	slides: AlbumSlide[];
	items: LightboxItem[];
}): void {
	function filesToDownload() {
		return items.flatMap(({ src }, index) => {
			const slide = slides[index];
			if (!canDownloadAlbumSlide(slide)) return [];
			const url = new URL(src, document.baseURI);
			return isProxiedMediaUrl(url)
				? [{ path: url.pathname, contentType: slide.contentType }]
				: [];
		});
	}

	lightbox.on("uiRegister", () => {
		if (currentPlatform() === "ios" || filesToDownload().length === 0)
			return;
		lightbox.pswp?.ui?.registerElement({
			name: "download-album",
			order: 16,
			isButton: true,
			title: t("media.album.download"),
			html: '<svg aria-hidden="true" class="pswp__icn" viewBox="0 0 32 32" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 23V8h16M9 27V12h18v15ZM18 15v8m-3-3 3 3 3-3"/></svg>',
			onClick: (_event, element) => {
				if (!(element instanceof HTMLButtonElement) || element.disabled)
					return;
				const files = filesToDownload();
				if (files.length === 0) return;
				element.disabled = true;
				void invoke("download_album", { albumId, files })
					.catch((error: unknown) => {
						showErrorToast({
							label: t("media.album.downloadFailed"),
							error,
						});
					})
					.finally(() => {
						element.disabled = false;
					});
			},
		});
	});
}
