import { test, expect } from "@playwright/test";

// Local audio playback with the sidebar player: start a file from Review,
// navigate away, and keep control of the sound from any page. Streams a real
// (generated) WAV through the API — this is the one flow no vitest can cover.

test("playback survives navigation and is controllable from the sidebar", async ({ page }) => {
  await page.goto("/review");

  const card = page.locator(".card", { hasText: "Playback Song" });
  await expect(card).toBeVisible();
  await card.getByTitle("Play local file").click();

  const sidebar = page.locator("aside.sidebar");
  await expect(sidebar).toContainText("Playing");
  await expect(sidebar).toContainText("DJ Gamma — Playback Song");

  // Navigate away — playback and controls must persist
  await sidebar.getByRole("link", { name: "Playlists" }).click();
  await expect(page).toHaveURL(/\/playlists/);
  await expect(sidebar).toContainText("Playing");
  await expect(sidebar).toContainText("DJ Gamma — Playback Song");

  await sidebar.getByRole("button", { name: "Pause" }).click();
  await expect(sidebar).toContainText("Paused");

  await sidebar.getByRole("button", { name: "Resume" }).click();
  await expect(sidebar).toContainText("Playing");

  await sidebar.getByRole("button", { name: "Stop" }).click();
  await expect(sidebar).not.toContainText("Playback Song");
});

test("track filter persists in the URL across reloads", async ({ page }) => {
  await page.goto("/playlists/e2e-playlist-1");

  const rows = page.locator("tbody tr");
  await expect(rows).toHaveCount(4);

  await page.getByPlaceholder("Filter by title or artist…").fill("Plain");
  await expect(page).toHaveURL(/[?&]q=Plain/);
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("Plain Filter Song");

  await page.reload();
  await expect(page.getByPlaceholder("Filter by title or artist…")).toHaveValue("Plain");
  await expect(rows).toHaveCount(1);
});
