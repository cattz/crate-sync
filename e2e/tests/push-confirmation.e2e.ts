import { test, expect, type Route } from "@playwright/test";

// The browser-side safety gate for the one operation that has destroyed data
// before: pushing a playlist to Spotify must funnel destructive pushes through
// a confirmation dialog, and dismissing it must NOT retry with confirmed=true.
//
// The /push endpoint itself is mocked (its server-side checks are covered by
// the vitest suite; reaching the confirmation branch for real would need live
// Spotify) — what's under test is the UI gate in PlaylistDetail.

const PUSH_URL = "**/api/playlists/e2e-playlist-1/push";

function requiresConfirmationResponse(route: Route) {
  return route.fulfill({
    json: {
      requiresConfirmation: true,
      confirmationMessage: "This push would remove 5 tracks from Spotify. Continue?",
      tracksAdded: 0,
      tracksRemoved: 5,
    },
  });
}

test("dismissing the confirmation dialog does not push", async ({ page }) => {
  const pushBodies: string[] = [];
  await page.route(PUSH_URL, (route) => {
    pushBodies.push(route.request().postData() ?? "");
    return requiresConfirmationResponse(route);
  });

  const dialogs: string[] = [];
  page.on("dialog", (dialog) => {
    dialogs.push(dialog.message());
    void dialog.dismiss();
  });

  await page.goto("/playlists/e2e-playlist-1");
  await page.getByRole("button", { name: "Push to Spotify" }).click();

  await expect.poll(() => dialogs.length).toBe(1);
  expect(dialogs[0]).toContain("remove 5 tracks");

  // Give a wrongly-issued confirmed push a moment to fire, then assert the
  // only request was the unconfirmed probe.
  await page.waitForTimeout(500);
  expect(pushBodies).toHaveLength(1);
  expect(pushBodies[0]).not.toContain('"confirmed":true');
});

test("accepting the confirmation dialog pushes with confirmed=true", async ({ page }) => {
  const pushBodies: string[] = [];
  await page.route(PUSH_URL, (route) => {
    const body = route.request().postData() ?? "";
    pushBodies.push(body);
    if (body.includes('"confirmed":true')) {
      return route.fulfill({ json: { ok: true, tracksAdded: 0, tracksRemoved: 5 } });
    }
    return requiresConfirmationResponse(route);
  });

  page.on("dialog", (dialog) => void dialog.accept());

  await page.goto("/playlists/e2e-playlist-1");
  await page.getByRole("button", { name: "Push to Spotify" }).click();

  await expect.poll(() => pushBodies.length).toBe(2);
  expect(pushBodies[1]).toContain('"confirmed":true');
});
