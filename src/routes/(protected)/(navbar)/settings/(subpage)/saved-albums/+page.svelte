<script lang="ts">
	import FolderLockIcon from "phosphor-svelte/lib/FolderLockIcon";
	import TrashIcon from "phosphor-svelte/lib/TrashIcon";

	import {
		type SavedAlbum,
		savedAlbumsFor,
		savedSlides,
	} from "#lib/albums/saved-albums.svelte.ts";
	import { showErrorToast } from "#lib/api/error-toast.ts";
	import {
		albumDisplayName,
		albumItemCountLabel,
		readyAlbumMedia,
	} from "#lib/components/album/album.ts";
	import AlbumPreview from "#lib/components/album/AlbumPreview.svelte";
	import * as AlertDialog from "#lib/components/ui/alert-dialog/index.ts";
	import { Button } from "#lib/components/ui/button/index.ts";
	import { Spinner } from "#lib/components/ui/spinner/index.ts";
	import SwitchField from "#lib/components/ui/switch-field/SwitchField.svelte";
	import { formatDate, formatNumber } from "#lib/i18n/format.ts";
	import { t } from "#lib/i18n/index.ts";
	import { dismissOnBackGesture } from "#lib/platform/back-gesture-event.svelte.ts";

	const { data }: import("./$types").PageProps = $props();
	const library = $derived(savedAlbumsFor(data.ourProfileId));
	let selected = $state.raw<SavedAlbum | null>(null);
	let confirming = $state(false);
	let deleting = $state(false);
	$effect(() => {
		void library.load();
	});
	dismissOnBackGesture({
		active: () => confirming,
		dismiss: () => (confirming = false),
	});

	function toggle(enabled: boolean) {
		try {
			library.setEnabled(enabled);
		} catch (error) {
			showErrorToast({
				label: t("settings.setting.errors.saveFailed"),
				error,
			});
		}
	}

	async function restore() {
		try {
			await library.restore();
		} catch (error) {
			showErrorToast({ label: t("media.saved.restoreFailed"), error });
		}
	}

	async function remove(album: SavedAlbum) {
		deleting = true;
		try {
			await library.remove(album);
		} catch (error) {
			showErrorToast({ label: t("media.saved.removeFailed"), error });
		} finally {
			deleting = false;
			selected = null;
		}
	}
</script>

<SwitchField
	title={t("media.saved.auto")}
	description={t("media.saved.description")}
	bind:checked={() => library.enabled, toggle}
/>
<section class="flex flex-wrap items-center gap-3 rounded-xl border p-4">
	<div
		class="min-w-40 flex-1 text-sm text-muted-foreground"
		aria-live="polite"
	>
		{#if library.restoring}
			{t("media.saved.restoring")}
		{:else if library.recovery}
			{#if library.recovery.restored}
				{t("media.saved.restored", {
					count: library.recovery.restored,
				})}
			{:else if !library.recovery.failed}
				{t("media.saved.noneFound")}
			{/if}
			{#if library.recovery.failed}{t(
					"media.saved.restoreIncomplete",
				)}{/if}
		{:else}
			{t("media.saved.restoreHelp")}
		{/if}
	</div>
	<Button
		variant="outline"
		disabled={library.restoring || !!library.pending || deleting}
		onclick={restore}
	>
		{#if library.restoring}<Spinner />{/if}{t("media.saved.restore")}
	</Button>
</section>
{#if library.loadFailed || library.failed}
	<div
		role="alert"
		class="flex items-center justify-between gap-3 rounded-xl border p-3 text-sm"
	>
		{library.loadFailed
			? t("media.saved.loadFailed")
			: t("media.saved.failed")}
		<Button variant="outline" onclick={() => library.retry()}
			>{t("common.actions.retry")}</Button
		>
	</div>
{/if}
{#if !library.loadFailed && (!library.loaded || library.pending)}
	<div
		class="flex items-center justify-center gap-2 py-4 text-sm text-muted-foreground"
		role="status"
	>
		<Spinner />{library.loaded
			? t("media.saved.saving")
			: t("common.spinner.a11y.loading")}
	</div>
{/if}
{#if library.albums.length}
	<div class="grid grid-cols-2 gap-x-3 gap-y-5 sm:grid-cols-3 lg:grid-cols-4">
		{#each library.albums as album (`${album.ownerId}-${album.albumId}`)}
			{@const slides = savedSlides(data.ourProfileId, album)}
			{@const kinds = readyAlbumMedia(slides)}
			{@const name = albumDisplayName(album.name)}
			{@const size = album.files.reduce(
				(sum, file) => sum + file.size,
				0,
			)}
			<article class="min-w-0">
				<AlbumPreview
					albumId={album.albumId}
					localSlides={slides}
					coverUrl={slides.find((s) =>
						s.contentType.startsWith("image/"),
					)?.url ?? null}
					label={`${t("media.saved.open")} · ${name}`}
					hasPhoto={kinds.hasPhoto}
					hasVideo={kinds.hasVideo}
					class="block aspect-3/4 w-full overflow-hidden rounded-xl"
				/>
				<div class="mt-2 flex items-start justify-between gap-1">
					<div class="min-w-0">
						<h2
							class="truncate text-sm font-medium"
							translate={album.name ? "no" : undefined}
						>
							{name}
						</h2>
						<p class="text-xs text-muted-foreground">
							{albumItemCountLabel(slides.length)} · {formatNumber(
								{
									value: size / 1_000_000,
									preset: "sizeMegabytes",
								},
							)}
						</p>
						<p class="text-xs text-muted-foreground">
							{formatDate({
								date: album.timestamp,
								preset: "monthDayYear",
							})} · #{album.ownerId}
						</p>
					</div>
					<Button
						variant="ghost"
						size="icon"
						aria-label={`${t("media.saved.remove")} · ${name}`}
						disabled={deleting || library.restoring}
						onclick={() => {
							selected = album;
							confirming = true;
						}}><TrashIcon /></Button
					>
				</div>
			</article>
		{/each}
	</div>
{:else if library.loaded && !library.pending && !library.failed}
	<div
		class="flex flex-col items-center gap-3 px-6 py-16 text-center text-sm text-muted-foreground"
	>
		<FolderLockIcon class="size-10" weight="duotone" />
		{t("media.saved.empty")}
	</div>
{/if}
<AlertDialog.Root bind:open={confirming}>
	<AlertDialog.Content>
		<AlertDialog.Header>
			<AlertDialog.Title>{t("media.saved.removeTitle")}</AlertDialog.Title
			>
			<AlertDialog.Description
				>{t("media.saved.removeDescription")}</AlertDialog.Description
			>
		</AlertDialog.Header>
		<AlertDialog.Footer>
			<AlertDialog.Cancel size="lg" data-autofocus
				>{t("common.actions.cancel")}</AlertDialog.Cancel
			>
			<AlertDialog.Action
				variant="destructive"
				size="lg"
				onclick={() => {
					confirming = false;
					if (selected) void remove(selected);
				}}>{t("common.actions.delete")}</AlertDialog.Action
			>
		</AlertDialog.Footer>
	</AlertDialog.Content>
</AlertDialog.Root>
