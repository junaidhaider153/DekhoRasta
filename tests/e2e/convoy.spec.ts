import { createRequire } from "node:module";
import path from "node:path";
import { expect, test } from "@playwright/test";
import dotenv from "dotenv";

dotenv.config({ path: path.resolve(process.cwd(), ".env") });

// Resolve `pg` cleanly from apps/api workspace without duplicating root dependencies.
const apiRequire = createRequire(path.resolve(process.cwd(), "apps/api/package.json"));
const { Pool } = apiRequire("pg") as {
  Pool: new (opts: { connectionString: string; max?: number }) => {
    query: <T extends Record<string, unknown>>(
      text: string,
      values?: unknown[]
    ) => Promise<{ rows: T[] }>;
    end: () => Promise<void>;
  };
};

const createdRoomIds: string[] = [];
let pgPool: InstanceType<typeof Pool> | null = null;

function getDbPool() {
  if (!pgPool) {
    const dbUrl = process.env["DATABASE_URL"];
    if (!dbUrl) {
      throw new Error("DATABASE_URL must be configured in .env to run E2E DB verification.");
    }
    pgPool = new Pool({ connectionString: dbUrl, max: 2 });
  }
  return pgPool;
}

test.afterAll(async () => {
  if (createdRoomIds.length > 0 && process.env["DATABASE_URL"]) {
    const pool = getDbPool();
    for (const roomId of createdRoomIds) {
      await pool.query("DELETE FROM trip_rooms WHERE id = $1::uuid", [roomId]);
    }
  }
  if (pgPool) {
    await pgPool.end();
    pgPool = null;
  }
});

test("loads /privacy with DekhoRasta branding and plain-language privacy guarantees", async ({
  page,
}) => {
  await page.goto("/privacy");
  await expect(page).toHaveTitle(/DekhoRasta/i);
  await expect(page.getByRole("heading", { name: /Privacy & Terms of Use/i })).toBeVisible();
  await expect(page.getByText(/DekhoRasta/i).first()).toBeVisible();
  await expect(page.getByText(/single rolling coordinate/i)).toBeVisible();
  await expect(page.getByText(/24-hour tombstone cleanup/i)).toBeVisible();
  await expect(page.getByText(/Kill Room/i).first()).toBeVisible();
  await expect(page.getByText(/Foreground Browser GPS Limitations/i)).toBeVisible();
});

test("runs full CONVOY create -> #t= join -> mocked GPS sync -> Road Flare -> Kill Room purge flow", async ({
  browser,
}) => {
  // Synthetic coordinates (~1.0 km apart) for deterministic Direct distance verification.
  const creatorContext = await browser.newContext({
    permissions: ["geolocation"],
    geolocation: { latitude: 31.5204, longitude: 74.3587, accuracy: 12 },
  });
  const travelerContext = await browser.newContext({
    permissions: ["geolocation"],
    geolocation: { latitude: 31.5294, longitude: 74.3587, accuracy: 14 },
  });

  const creatorPage = await creatorContext.newPage();
  const travelerPage = await travelerContext.newPage();

  try {
    // 1. Creator creates a CONVOY room on /
    await creatorPage.goto("/");
    await expect(creatorPage.getByRole("heading", { name: /DekhoRasta/i })).toBeVisible();

    await creatorPage.getByLabel(/Your Name/i).fill("Creator Car");
    await creatorPage.getByLabel(/Trip Title/i).fill("E2E Motorway Convoy");
    await creatorPage.getByRole("button", { name: "Create Convoy Room" }).click();

    await creatorPage.waitForURL(/\/trip\/[0-9a-f-]+$/);
    const roomIdMatch = creatorPage.url().match(/\/trip\/([0-9a-f-]+)$/);
    expect(roomIdMatch).not.toBeNull();
    const roomId = roomIdMatch![1]!;
    createdRoomIds.push(roomId);

    // Open Share / QR modal and extract #t= invite URL & 6-char short code.
    await creatorPage.getByRole("button", { name: "Share / QR" }).click();
    const shareDialog = creatorPage.getByRole("dialog", { name: "Share trip invite" });
    await expect(shareDialog).toBeVisible();

    const inviteUrlText = (
      await shareDialog.locator("p").filter({ hasText: "/join#t=" }).first().textContent()
    )?.trim();
    expect(inviteUrlText).toBeTruthy();
    expect(inviteUrlText).toContain("/join#t=");

    const shortCodeText = (
      await shareDialog.locator("div.font-mono").first().textContent()
    )?.trim();
    expect(shortCodeText).toMatch(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/);

    await shareDialog.getByRole("button", { name: "Close" }).click();

    // 2. Traveler opens /join#t=<token>, verifies #t= is immediately stripped from URL, previews & joins.
    const invitePathWithFragment = new URL(inviteUrlText!).pathname + new URL(inviteUrlText!).hash;
    await travelerPage.goto(invitePathWithFragment);

    await expect(travelerPage.getByRole("heading", { name: "E2E Motorway Convoy" })).toBeVisible();
    await expect(travelerPage.getByText("Location & Privacy Disclosure")).toBeVisible();
    expect(travelerPage.url()).not.toContain("#t=");

    await travelerPage.getByLabel(/Your Display Name/i).fill("Traveler Car");
    await travelerPage.locator('input[type="checkbox"]').check();
    await travelerPage.getByRole("button", { name: "Join Trip Room" }).click();

    await travelerPage.waitForURL(new RegExp(`/trip/${roomId}$`));

    // 3. Both grant mocked GPS and tap "Share My Location".
    await creatorPage.getByRole("button", { name: "Share My Location" }).click();
    await travelerPage.getByRole("button", { name: "Share My Location" }).click();

    // Verify honest foreground disclosure on both screens.
    await expect(
      creatorPage.getByText(/Keep this screen open to share your location/i)
    ).toBeVisible();
    await expect(
      travelerPage.getByText(/Keep this screen open to share your location/i)
    ).toBeVisible();

    // Verify live participant strip on both clients shows LIVE status and ~1.0 km Direct distance.
    const creatorTray = creatorPage.getByRole("region", {
      name: "Convoy controls and participants",
    });
    const travelerTray = travelerPage.getByRole("region", {
      name: "Convoy controls and participants",
    });
    await expect(creatorTray.getByText("Traveler Car")).toBeVisible();
    await expect(travelerTray.getByText("Creator Car")).toBeVisible();
    await expect(creatorTray.getByText(/LIVE \(\d+s\)/).first()).toBeVisible();
    await expect(travelerTray.getByText(/LIVE \(\d+s\)/).first()).toBeVisible();
    await expect(creatorTray.getByText(/1\.0 km direct/)).toBeVisible();
    await expect(travelerTray.getByText(/1\.0 km direct/)).toBeVisible();

    // Tap Traveler Car card -> verify synced map callout displays "1.0 km direct from you" and dismisses cleanly.
    await creatorTray.getByRole("button", { name: /Traveler Car/ }).click();
    const callout = creatorPage.getByRole("region", { name: "Selected vehicle distance" });
    await expect(callout).toBeVisible();
    await expect(callout).toContainText("1.0 km direct from you");
    await callout.getByRole("button", { name: "Close distance callout" }).click();
    await expect(callout).toBeHidden();

    // Verify live_locations persisted both rows in Postgres.
    const pool = getDbPool();
    await expect
      .poll(async () => {
        const res = await pool.query<{ count: string }>(
          "SELECT COUNT(*)::text AS count FROM live_locations WHERE room_id = $1::uuid",
          [roomId]
        );
        return Number(res.rows[0]?.count ?? 0);
      })
      .toBe(2);

    // 4. Creator sends a Road Flare; Traveler sees active flare banner; Creator resolves it.
    await creatorTray.getByRole("button", { name: /Chai/i }).click();

    const travelerBanner = travelerPage
      .getByRole("status")
      .filter({ hasText: /Chai Stop/i });
    await expect(travelerBanner).toBeVisible();
    await expect(travelerBanner).toContainText(/Creator Car/);

    const creatorBanner = creatorPage
      .getByRole("status")
      .filter({ hasText: /Chai Stop/i });
    await expect(creatorBanner).toBeVisible();
    await creatorBanner.getByRole("button", { name: "Resolve" }).click();

    await expect(creatorBanner).toBeHidden();
    await expect(travelerBanner).toBeHidden();

    // 5. Creator runs 2-step Kill Room; both clients clear localStorage and show terminal screen.
    await creatorPage.getByRole("button", { name: "End / Kill" }).click();
    const endDialog = creatorPage.getByRole("dialog", { name: "End or Kill Trip Room" });
    await expect(endDialog).toBeVisible();
    await endDialog.getByRole("button", { name: "Kill Room..." }).click();
    await endDialog.getByRole("button", { name: "Confirm Kill Room Now" }).click();

    await expect(
      creatorPage.getByRole("heading", { name: /Room Killed — Location Data Erased/i })
    ).toBeVisible();
    await expect(
      travelerPage.getByRole("heading", { name: /Room Killed — Location Data Erased/i })
    ).toBeVisible();

    const creatorStorage = await creatorPage.evaluate(
      (id) => window.localStorage.getItem(`rl:room:${id}`),
      roomId
    );
    const travelerStorage = await travelerPage.evaluate(
      (id) => window.localStorage.getItem(`rl:room:${id}`),
      roomId
    );
    expect(creatorStorage).toBeNull();
    expect(travelerStorage).toBeNull();

    // Verify 0 rows remain in live_locations for this room in Supabase Postgres.
    const postKillCount = await pool.query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM live_locations WHERE room_id = $1::uuid",
      [roomId]
    );
    expect(Number(postKillCount.rows[0]?.count ?? -1)).toBe(0);
  } finally {
    await creatorContext.close();
    await travelerContext.close();
  }
});

test("runs full GUIDE_ME create -> GUIDE_JOIN #t= invite -> drop pin -> Google Maps warning -> clear/kill purge flow", async ({
  browser,
}) => {
  const creatorContext = await browser.newContext({
    permissions: ["geolocation"],
    geolocation: { latitude: 31.5204, longitude: 74.3587, accuracy: 12 },
  });
  const guideContext = await browser.newContext();

  const creatorPage = await creatorContext.newPage();
  const guidePage = await guideContext.newPage();

  try {
    // 1. Creator selects Guide Me on / and creates a GUIDE_ME room.
    await creatorPage.goto("/");
    await creatorPage.getByRole("radio", { name: /Guide Me/i }).click();
    await creatorPage.getByLabel(/Your Name/i).fill("Driver Lead");
    await creatorPage.getByLabel(/Trip Title/i).fill("E2E Guide Me Route");
    await creatorPage.getByRole("button", { name: "Create Guide Me Room" }).click();

    await creatorPage.waitForURL(/\/trip\/[0-9a-f-]+$/);
    const roomIdMatch = creatorPage.url().match(/\/trip\/([0-9a-f-]+)$/);
    expect(roomIdMatch).not.toBeNull();
    const roomId = roomIdMatch![1]!;
    createdRoomIds.push(roomId);

    // 2. Creator generates a Co-Pilot Guide Invite (#t= link) in Share / QR modal.
    await creatorPage.getByRole("button", { name: "Share / QR" }).click();
    const shareDialog = creatorPage.getByRole("dialog", { name: "Share trip invite" });
    await expect(shareDialog).toBeVisible();
    await shareDialog.getByRole("button", { name: "Generate Co-Pilot Guide Link" }).click();

    const guideInviteEl = shareDialog.getByTestId("guide-invite-url");
    await expect(guideInviteEl).toBeVisible();
    const guideInviteUrl = (await guideInviteEl.textContent())?.trim();
    expect(guideInviteUrl).toContain("/join#t=");
    await shareDialog.getByRole("button", { name: "Close" }).click();

    // 3. Guide opens /join#t=<token>, verifies #t= stripped & GUIDE_ME badge, joins as GUIDE.
    const guidePath =
      new URL(guideInviteUrl!).pathname + new URL(guideInviteUrl!).hash;
    await guidePage.goto(guidePath);
    await expect(guidePage.getByRole("heading", { name: "E2E Guide Me Route" })).toBeVisible();
    await expect(guidePage.getByText("GUIDE_ME")).toBeVisible();
    expect(guidePage.url()).not.toContain("#t=");

    await guidePage.getByLabel(/Your Display Name/i).fill("Remote Co-Pilot");
    await guidePage.locator('input[type="checkbox"]').check();
    await guidePage.getByRole("button", { name: "Join Trip Room" }).click();
    await guidePage.waitForURL(new RegExp(`/trip/${roomId}$`));

    // Verify GUIDE sees co-pilot non-sharing notice and Guide Pins drawer (0 / 3).
    await expect(guidePage.getByText(/Co-pilot Guide mode/i)).toBeVisible();
    const guideDrawer = guidePage.getByRole("region", { name: "Guide Me pins" });
    await expect(guideDrawer).toContainText("0 / 3");

    // 4. Guide drops a Guide Pin by tapping the map + selecting label.
    await guideDrawer.getByRole("button", { name: /\+ Drop Turn Pin/i }).click();
    const guideMap = guidePage.getByLabel("Live convoy map");
    await expect(guideMap).toBeVisible();
    // Wait briefly for MapLibre canvas to attach click handlers then tap map center.
    await guidePage.waitForTimeout(600);
    await guideMap.click({ position: { x: 240, y: 180 } });

    await guideDrawer.getByLabel("Guide pin label").fill("Turn left at gate");
    await guideDrawer.getByRole("button", { name: "Drop Pin" }).click();

    // Verify both Guide and Creator see pin #1 ("Turn left at gate") and 1 / 3 counter.
    await expect(guideDrawer).toContainText("1 / 3");
    await expect(guideDrawer).toContainText("Turn left at gate");

    const creatorDrawer = creatorPage.getByRole("region", { name: "Guide Me pins" });
    await expect(creatorDrawer).toContainText("1 / 3");
    await expect(creatorDrawer).toContainText("Turn left at gate");

    // 5. Creator starts sharing mocked GPS and taps "Open in Google Maps" -> pause warning confirm triggers.
    await creatorPage.getByRole("button", { name: "Share My Location" }).click();
    await expect(
      creatorPage.getByText(/Keep this screen open to share your location/i)
    ).toBeVisible();

    let pauseConfirmMessage = "";
    creatorPage.once("dialog", async (dialog) => {
      pauseConfirmMessage = dialog.message();
      await dialog.dismiss();
    });
    await creatorDrawer.getByRole("button", { name: "Open in Google Maps" }).click();
    expect(pauseConfirmMessage).toMatch(/location pauses while you are in another app/i);

    // 6. Guide clears the pin -> clears on both clients (0 / 3).
    await guideDrawer.getByRole("button", { name: "Clear" }).click();
    await expect(guideDrawer).toContainText("0 / 3");
    await expect(creatorDrawer).toContainText("0 / 3");

    // 7. Creator runs 2-step Kill Room -> both see terminal screen and 0 rows remain in guide_waypoints & live_locations.
    await creatorPage.getByRole("button", { name: "End / Kill" }).click();
    const endDialog = creatorPage.getByRole("dialog", { name: "End or Kill Trip Room" });
    await endDialog.getByRole("button", { name: "Kill Room..." }).click();
    await endDialog.getByRole("button", { name: "Confirm Kill Room Now" }).click();

    await expect(
      creatorPage.getByRole("heading", { name: /Room Killed — Location Data Erased/i })
    ).toBeVisible();
    await expect(
      guidePage.getByRole("heading", { name: /Room Killed — Location Data Erased/i })
    ).toBeVisible();

    const pool = getDbPool();
    const pinCount = await pool.query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM guide_waypoints WHERE room_id = $1::uuid",
      [roomId]
    );
    const locCount = await pool.query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM live_locations WHERE room_id = $1::uuid",
      [roomId]
    );
    expect(Number(pinCount.rows[0]?.count ?? -1)).toBe(0);
    expect(Number(locCount.rows[0]?.count ?? -1)).toBe(0);
  } finally {
    await creatorContext.close();
    await guideContext.close();
  }
});
