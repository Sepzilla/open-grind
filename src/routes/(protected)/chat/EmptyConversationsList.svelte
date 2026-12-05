<script lang="ts">
	import ArchiveIcon from "phosphor-svelte/lib/ArchiveIcon";
	import ChatCircleSlashIcon from "phosphor-svelte/lib/ChatCircleSlashIcon";
	import FunnelIcon from "phosphor-svelte/lib/FunnelIcon";

	import * as Empty from "#lib/components/ui/empty/index.ts";
	import { t } from "#lib/i18n/index.ts";
	import Rich from "#lib/i18n/Rich.svelte";
	import { below } from "#lib/util/breakpoints.svelte.ts";

	let {
		filtered = false,
		archived = false,
	}: { filtered?: boolean; archived?: boolean } = $props();

	const Icon = $derived(
		archived ? ArchiveIcon : filtered ? FunnelIcon : ChatCircleSlashIcon,
	);
	const mobile = below("split");
</script>

<Empty.Root>
	<Empty.Header>
		<Empty.Media variant="icon">
			<Icon weight="fill" />
		</Empty.Media>
		{#if archived}
			<Empty.Title>{t("chat.conversations.archive.empty")}</Empty.Title>
			<Empty.Description>
				{mobile.current
					? t("chat.conversations.archive.emptyTouch")
					: t("chat.conversations.archive.emptyMenu")}
			</Empty.Description>
		{:else if filtered}
			<Empty.Title>{t("common.filters.noResults")}</Empty.Title>
			<Empty.Description>
				{t("chat.conversations.empty.filteredDescription")}
			</Empty.Description>
		{:else}
			<Empty.Title>{t("chat.conversations.empty.title")}</Empty.Title>
			<Empty.Description>
				<Rich key="chat.conversations.empty.description">
					{#snippet gridLink(text)}<a href="/">{text}</a>{/snippet}
				</Rich>
			</Empty.Description>
		{/if}
	</Empty.Header>
</Empty.Root>
