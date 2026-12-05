<script lang="ts">
	import ApiErrorDisplay from "#lib/components/feedback/ApiErrorDisplay.svelte";
	import PagingSentinel from "#lib/components/shared/PagingSentinel.svelte";
	import Skeleton from "#lib/components/ui/skeleton/skeleton.svelte";
	import { t } from "#lib/i18n/index.ts";
	import type { SentinelPaging } from "#lib/util/sentinel-paging.svelte.ts";
	import EmptyConversationsList from "./EmptyConversationsList.svelte";

	let {
		paging,
		hasMore,
		listEmpty,
		filtered,
		archived = false,
	}: {
		paging: SentinelPaging;
		hasMore: boolean;
		listEmpty: boolean;
		filtered: boolean;
		archived?: boolean;
	} = $props();
</script>

{#snippet sentinel()}
	<PagingSentinel
		{paging}
		data-slot="conversation-paging-sentinel"
		class="h-0"
	/>
{/snippet}

<div role="status" class="sr-only">
	{paging.running
		? t("chat.conversations.a11y.loadingMore")
		: paging.failure
			? t("chat.conversations.errors.loadMoreFailed")
			: ""}
</div>
{#if listEmpty && !hasMore}
	<EmptyConversationsList {filtered} {archived} />
{/if}
{#if hasMore}
	{#if listEmpty}
		{@render sentinel()}
	{/if}
	{#if paging.failure}
		<div class={["flex", { "flex-1": listEmpty }]}>
			<ApiErrorDisplay
				error={paging.failure}
				onRetry={() => paging.retry()}
				class="m-auto"
			/>
		</div>
	{:else if paging.running || listEmpty}
		{#each Array(listEmpty ? 8 : 6)}
			<Skeleton class="h-24.5 w-full shrink-0" />
		{/each}
	{/if}
	{#if !listEmpty}
		{@render sentinel()}
	{/if}
{/if}
