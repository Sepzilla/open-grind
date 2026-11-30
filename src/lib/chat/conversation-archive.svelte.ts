import { SvelteSet } from "svelte/reactivity";
import z from "zod";

import { showErrorToast } from "#lib/api/error-toast.ts";
import { t } from "#lib/i18n/index.ts";

const PREFIX = "chat:archive:";
const storedIdsSchema = z.array(z.string());

export function clearStoredChatArchives(): void {
	if (typeof localStorage === "undefined") return;
	for (const key of Object.keys(localStorage)) {
		if (key.startsWith(PREFIX)) localStorage.removeItem(key);
	}
}

export class ConversationArchive {
	#key: string;
	#ids = $state(new SvelteSet<string>());

	constructor(profileId: number) {
		this.#key = `${PREFIX}${profileId}`;
		try {
			if (typeof localStorage === "undefined") return;
			const stored = localStorage.getItem(this.#key);
			if (stored !== null)
				this.#ids = new SvelteSet(
					storedIdsSchema.parse(JSON.parse(stored)),
				);
		} catch (error) {
			console.error(error);
		}
	}

	get size(): number {
		return this.#ids.size;
	}

	has(conversationId: string): boolean {
		return this.#ids.has(conversationId);
	}

	set(conversationIds: string[], archived: boolean): boolean {
		try {
			return this.#save(conversationIds, archived);
		} catch (error) {
			showErrorToast({
				label: archived
					? t("chat.conversations.archive.archiveFailed")
					: t("chat.conversations.archive.restoreFailed"),
				error,
			});
			return false;
		}
	}

	forget(conversationId: string): void {
		try {
			this.#save([conversationId], false);
		} catch (error) {
			this.#ids.delete(conversationId);
			console.error(error);
		}
	}

	#save(conversationIds: string[], archived: boolean): boolean {
		const next = new SvelteSet(this.#ids);
		for (const id of conversationIds) {
			if (archived) next.add(id);
			else next.delete(id);
		}
		if (next.size === this.#ids.size) return false;
		if (next.size === 0) localStorage.removeItem(this.#key);
		else localStorage.setItem(this.#key, JSON.stringify([...next]));
		this.#ids = next;
		return true;
	}
}
