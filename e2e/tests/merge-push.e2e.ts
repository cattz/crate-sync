import { test, expect, type Page } from "@playwright/test";

// Merge dialog "Push to Spotify" checkbox (zghg). Both endpoints are mocked:
// merge and push have their own vitest coverage; what's under test is that
// the dialog pushes only when asked, never with confirmed=true, and reports
// the result inline.

const MERGE_URL = "**/api/playlists/merge";
const PUSH_URL = "**/api/playlists/e2e-merged/push";

async function mockMerge(page: Page) {
  await page.route(MERGE_URL, (route) =>
    route.fulfill({
      json: { ok: true, targetId: "e2e-merged", added: 3, duplicates: 0, sourcesDeleted: 0, dryRun: false },
    }),
  );
}

async function openMergeDialog(page: Page) {
  await page.goto("/playlists");
  await page.getByRole("row", { name: /E2E Crate/ }).getByRole("checkbox").check();
  await page.getByRole("button", { name: "Merge", exact: true }).click();
  await page.getByPlaceholder("New playlist name...").fill("E2E Merged");
}

test("merge without the checkbox does not push", async ({ page }) => {
  await mockMerge(page);
  let pushes = 0;
  await page.route(PUSH_URL, (route) => {
    pushes++;
    return route.fulfill({ json: { tracksAdded: 3, tracksRemoved: 0 } });
  });

  await openMergeDialog(page);
  await page.locator(".modal").getByRole("button", { name: "Merge" }).click();

  await expect(page.getByText("Added 3 tracks, 0 duplicates skipped")).toBeVisible();
  await page.waitForTimeout(500);
  expect(pushes).toBe(0);
  await expect(page.getByRole("button", { name: "Close" })).toBeVisible();
});

test("merge with the checkbox pushes the target and reports it", async ({ page }) => {
  await mockMerge(page);
  const pushBodies: string[] = [];
  await page.route(PUSH_URL, (route) => {
    pushBodies.push(route.request().postData() ?? "");
    return route.fulfill({ json: { created: true, tracksAdded: 3, tracksRemoved: 0, unmatched: [] } });
  });

  await openMergeDialog(page);
  await page.getByLabel("Push to Spotify").check();
  await page.locator(".modal").getByRole("button", { name: "Merge" }).click();

  await expect(page.getByText("Created on Spotify: 3 added, 0 removed")).toBeVisible();
  expect(pushBodies).toHaveLength(1);
  expect(pushBodies[0]).not.toContain('"confirmed":true');
});

test("a push that needs confirmation stops and says so", async ({ page }) => {
  await mockMerge(page);
  const pushBodies: string[] = [];
  await page.route(PUSH_URL, (route) => {
    pushBodies.push(route.request().postData() ?? "");
    return route.fulfill({
      json: {
        requiresConfirmation: true,
        confirmationMessage: "This push will remove 5 tracks from \"E2E Merged\" on Spotify. Confirm?",
        tracksAdded: 0,
        tracksRemoved: 5,
      },
    });
  });
  const dialogs: string[] = [];
  page.on("dialog", (dialog) => {
    dialogs.push(dialog.message());
    void dialog.dismiss();
  });

  await openMergeDialog(page);
  await page.getByLabel("Push to Spotify").check();
  await page.locator(".modal").getByRole("button", { name: "Merge" }).click();

  await expect(page.getByText(/Not pushed: This push will remove 5 tracks/)).toBeVisible();
  await page.waitForTimeout(500);
  expect(pushBodies).toHaveLength(1);
  expect(pushBodies[0]).not.toContain('"confirmed":true');
  expect(dialogs).toHaveLength(0);
});
