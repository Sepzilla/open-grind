import { expect, type Locator, type Page, test } from "@playwright/test";

import {
	DEMO_CONVERSATION,
	FIRST_ROUTE_COMPILE_MS,
	installTauriShim,
	TrustedTouch,
} from "./support/app";

const archivedToggle = (page: Page) =>
	page.getByRole("button", { name: "Archived", exact: true });
const inbox = (page: Page) => page.getByRole("grid", { name: "Inbox" });
const archive = (page: Page) => page.getByRole("grid", { name: "Archived" });
const CONVERSATION_LINK = '[data-slot="profile-item-link"]:visible';
const conversationLinks = (page: Page) =>
	inbox(page).locator(CONVERSATION_LINK);

async function longPressChat(page: Page, chat: Locator) {
	const touch = await TrustedTouch.attach(page);
	await chat.scrollIntoViewIfNeeded();
	const box = await chat.boundingBox();
	if (!box) throw new Error("Chat has no touch target");
	await touch.start(box.x + box.width / 2, box.y + box.height / 2);
	await expect(
		page.getByRole("button", { name: "Exit selection" }),
	).toBeVisible();
	await touch.end();
}

test("archives a chat across reloads and restores it from the archive", async ({
	page,
}) => {
	await installTauriShim(page, { platform: "macos" });
	await page.setViewportSize({ width: 1280, height: 800 });
	await page.goto("/chat");
	const selector = `a[href="${DEMO_CONVERSATION}"]:visible`;
	const inboxChat = inbox(page).locator(selector);
	await inboxChat.waitFor({ timeout: FIRST_ROUTE_COMPILE_MS });
	await inboxChat.click({ button: "right" });
	await page.getByRole("menuitem", { name: "Archive", exact: true }).click();
	await expect(inboxChat).toHaveCount(0);

	await page.reload();
	await conversationLinks(page).first().waitFor();
	await expect(inboxChat).toHaveCount(0);
	await archivedToggle(page).click();
	const archivedChat = archive(page).locator(selector);
	await archivedChat.click();
	await expect(page).toHaveURL(new RegExp(`${DEMO_CONVERSATION}$`));

	await archivedChat.focus();
	await page.keyboard.press("ContextMenu");
	await page.getByRole("menuitem", { name: "Restore to Inbox" }).focus();
	await page.keyboard.press("Enter");
	await expect(page.getByText("No Archived Chats")).toBeVisible();
	await expect(archivedToggle(page)).toBeFocused();
	await archivedToggle(page).click();
	await expect(inboxChat).toBeVisible();
});

test("archives and restores a selection on mobile", async ({ page }) => {
	await installTauriShim(page, { platform: "android" });
	await page.goto("/chat");
	await conversationLinks(page)
		.first()
		.waitFor({ timeout: FIRST_ROUTE_COMPILE_MS });
	const links = await conversationLinks(page).evaluateAll((elements) =>
		elements.slice(0, 2).map((element) => element.getAttribute("href")),
	);
	await longPressChat(page, conversationLinks(page).first());
	const selectionToggle = '[data-slot="profile-item-selection-toggle"]';
	await inbox(page).locator(selectionToggle).nth(1).tap();
	await page.getByRole("button", { name: "Archive selected" }).tap();
	await expect(page.getByText("Moved to Archived")).toBeVisible();
	for (const link of links)
		await expect(
			inbox(page).locator(`a[href="${link}"]:visible`),
		).toHaveCount(0);

	await archivedToggle(page).tap();
	const archivedLinks = archive(page).locator(CONVERSATION_LINK);
	await expect(archivedLinks).toHaveCount(2);
	await longPressChat(page, archivedLinks.first());
	await archive(page).locator(selectionToggle).nth(1).tap();
	await page.getByRole("button", { name: "Restore selected to Inbox" }).tap();
	await expect(page.getByText("No Archived Chats")).toBeVisible();
	await expect(
		page.getByText("Restored to Inbox", { exact: true }),
	).toBeVisible();
	await archivedToggle(page).tap();
	for (const link of links)
		await expect(
			inbox(page).locator(`a[href="${link}"]:visible`),
		).toBeVisible();
});
