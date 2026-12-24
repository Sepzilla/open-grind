<script lang="ts">
	import {
		savedAlbumsFor,
		savedSlides,
	} from "#lib/albums/saved-albums.svelte.ts";
	import { isIndefiniteAlbum } from "#lib/components/album/album-download.ts";
	import { readyAlbumMedia } from "#lib/components/album/album.ts";
	import AlbumPreview from "#lib/components/album/AlbumPreview.svelte";
	import { t } from "#lib/i18n/index.ts";
	import type { AlbumMessage } from "#lib/model/messaging/messages.ts";
	import { getConversationState } from "../../conversation-state.svelte";
	import { AlbumMessageState } from "./album-message.svelte";
	import LockedMedia from "./LockedMedia.svelte";
	import { mediaRenewal } from "./media-renewal";
	import { MessageMediaState } from "./message-media.svelte";
	import { singleClick } from "./single-click";

	let {
		message,
		downloadable = false,
		senderId,
		timestamp,
	}: {
		message: AlbumMessage["body"];
		downloadable?: boolean;
		senderId: number;
		timestamp: number;
	} = $props();

	const media = new MessageMediaState();
	const renewMedia = mediaRenewal();
	const album = new AlbumMessageState({ message: () => message });

	const conversation = getConversationState();
	const eligible = $derived(downloadable && isIndefiniteAlbum(message));
	const library = $derived(
		!album.isViewable &&
			eligible &&
			senderId !== conversation().ourProfileId
			? savedAlbumsFor(conversation().ourProfileId)
			: undefined,
	);
	$effect(() => {
		void library?.load();
	});
	const saved = $derived(
		library?.find(message.ownerProfileId ?? senderId, message.albumId),
	);

	const className: import("svelte/elements").ClassValue = $derived([
		"aspect-3/4 h-auto",
		media.widthClass,
		{
			"ring ring-accent": message.hasUnseenContent,
			"size-full": media.clone,
		},
	]);

	const contentClass: import("svelte/elements").ClassValue = $derived([
		"rounded-xl",
		media.cornerClass,
	]);
	function attachPreview(element: HTMLElement) {
		const stopMedia = media.attach(element);
		const stopClick = singleClick(element);
		return () => {
			stopMedia?.();
			stopClick?.();
		};
	}
</script>

{#if album.isViewable}
	<AlbumPreview
		albumId={message.albumId}
		coverUrl={message.coverUrl}
		hasPhoto={message.hasPhoto}
		hasVideo={message.hasVideo}
		ourAlbum={album.isOurAlbum}
		downloadable={eligible}
		onloaded={eligible &&
		message.isViewable &&
		!album.isOurAlbum &&
		(message.ownerProfileId === null || message.ownerProfileId === senderId)
			? (loaded) => {
					if (loaded.albumId === message.albumId)
						savedAlbumsFor(conversation().ourProfileId).remember(
							loaded,
							senderId,
							timestamp,
						);
				}
			: undefined}
		class={className}
		{contentClass}
		attach={attachPreview}
		onexpired={renewMedia}
		onreply={album.canReply ? album.reply : undefined}
		onreact={album.canReply ? album.react : undefined}
	>
		{@render media.adornments?.()}
	</AlbumPreview>
{:else if saved && library}
	{@const slides = savedSlides(library.profileId, saved)}
	{@const kinds = readyAlbumMedia(slides)}
	<AlbumPreview
		albumId={saved.albumId}
		localSlides={slides}
		label={t("media.saved.open")}
		coverUrl={null}
		hasPhoto={kinds.hasPhoto}
		hasVideo={kinds.hasVideo}
		class={className}
		{contentClass}
		attach={attachPreview}
	>
		<span class="absolute inset-x-2 top-1/3 text-center text-sm font-medium"
			>{t("media.saved.copy")}</span
		>
		{@render media.adornments?.()}
	</AlbumPreview>
{:else}
	<div
		data-slot="locked-album"
		class={[className, contentClass, "relative"]}
		{@attach media.attach}
	>
		<LockedMedia class={media.cornerClass} />
		{@render media.adornments?.()}
	</div>
{/if}
