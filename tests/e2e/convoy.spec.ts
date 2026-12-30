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
  await expect(page.getByText(/Free hosting sleep/i)).toBeVisible();
  await expect(page.getByText(/Supabase Free/i)).toBeVisible();
  await expect(page.getByText(/Render Free/i).first()).toBeVisible();
  await expect(page.getByText(/Vercel Hobby/i)).toBeVisible();
  await expect(page.getByText("dekhorasta@support")).toBeVisible();
  await expect(page.locator('a[href^="mailto:"]')).toHaveCount(0);
});

test("runs full CONVOY create -> #t= join -> mocked GPS sync -> Flare sheet -> Kill Room purge flow", async ({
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
    // 1. Creator creates a CONVOY room on simplified 2-tab Home (confirm Safe Trip card is removed).
    await creatorPage.goto("/");
    await expect(creatorPage.getByRole("heading", { name: /DekhoRasta/i })).toBeVisible();
    await expect(creatorPage.getByText(/Safe Trip/i)).toHaveCount(0);

    await creatorPage.getByLabel(/Your Name/i).fill("Creator Car");
    await creatorPage.getByRole("button", { name: /More options/i }).click();
    await creatorPage.getByLabel(/Trip Title/i).fill("E2E Motorway Convoy");
    await creatorPage.getByRole("button", { name: "Start Convoy" }).click();

    await creatorPage.waitForURL(/\/trip\/[0-9a-f-]+$/);
    const roomIdMatch = creatorPage.url().match(/\/trip\/([0-9a-f-]+)$/);
    expect(roomIdMatch).not.toBeNull();
    const roomId = roomIdMatch![1]!;
    createdRoomIds.push(roomId);

    // Confirm Flare UI is hidden before GPS sharing starts and 0 watching is not shown.
    await expect(creatorPage.getByRole("button", { name: /Alert/i })).toHaveCount(0);
    await expect(creatorPage.getByText(/0 watching/i)).toHaveCount(0);

    // Open Invite modal and extract #t= invite URL & 6-char short code.
    await creatorPage.getByRole("button", { name: "Invite" }).click();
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

    // Verify slim foreground disclosure pill on both screens.
    await expect(
      creatorPage.getByText(/Keep screen open to share location/i)
    ).toBeVisible();
    await expect(
      travelerPage.getByText(/Keep screen open to share location/i)
    ).toBeVisible();

    // Expand collapsible car strip pill -> verify human copy, Live, 1.0 km direct, and tap-car callout.
    const carsPill = creatorPage.getByRole("button", { name: /2 cars live/i });
    await expect(carsPill).toBeVisible();
    await carsPill.click();

    const creatorList = creatorPage.getByRole("region", { name: "Trip participants" });
    await expect(creatorList).toBeVisible();
    await expect(creatorList.getByText("Traveler Car")).toBeVisible();
    await expect(creatorList.getByText("Live").first()).toBeVisible();
    await expect(creatorList.getByText("1.0 km direct")).toBeVisible();

    // Tap Traveler Car row -> selects car and opens map callout ("1.0 km direct from you").
    await creatorList.getByRole("button", { name: /Traveler Car/ }).click();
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

    // 4. Creator opens Flare bottom sheet, sends Chai alert; Traveler sees banner; Creator resolves it.
    await creatorPage.getByRole("button", { name: /Alert/i }).click();
    const flareDialog = creatorPage.getByRole("dialog", { name: "Send road alert" });
    await expect(flareDialog).toBeVisible();
    await flareDialog.getByRole("button", { name: /Chai/i }).click();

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

    // 5. Creator opens ••• menu -> End / Kill Room -> 2-step Kill Room confirm.
    await creatorPage.getByRole("button", { name: "Trip options" }).click();
    await creatorPage.getByRole("menuitem", { name: "End / Kill Room" }).click();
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

test("runs full GUIDE_ME create -> GUIDE_JOIN #t= invite -> drop pin -> clear/kill purge flow (no Google Maps handoff)", async ({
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
    // 1. Creator opens More options on /, selects Guide Me, and starts a GUIDE_ME room.
    await creatorPage.goto("/");
    await creatorPage.getByLabel(/Your Name/i).fill("Driver Lead");
    await creatorPage.getByRole("button", { name: /More options/i }).click();
    await creatorPage.getByRole("radio", { name: /Guide Me/i }).click();
    await creatorPage.getByLabel(/Trip Title/i).fill("E2E Guide Me Route");
    await creatorPage.getByRole("button", { name: "Start Guide Me" }).click();

    await creatorPage.waitForURL(/\/trip\/[0-9a-f-]+$/);
    const roomIdMatch = creatorPage.url().match(/\/trip\/([0-9a-f-]+)$/);
    expect(roomIdMatch).not.toBeNull();
    const roomId = roomIdMatch![1]!;
    createdRoomIds.push(roomId);

    // 2. Creator generates a Co-Pilot Guide Invite (#t= link) in Invite modal.
    await creatorPage.getByRole("button", { name: "Invite" }).click();
    const shareDialog = creatorPage.getByRole("dialog", { name: "Share trip invite" });
    await expect(shareDialog).toBeVisible();
    await shareDialog.getByRole("button", { name: "Generate Co-Pilot Guide Link" }).click();

    const guideInviteEl = shareDialog.getByTestId("guide-invite-url");
    await expect(guideInviteEl).toBeVisible();
    const guideInviteUrl = (await guideInviteEl.textContent())?.trim();
    expect(guideInviteUrl).toContain("/join#t=");
    await shareDialog.getByRole("button", { name: "Close" }).click();

    // 3. Guide opens /join#t=<token>, verifies #t= stripped & Guide Me badge, joins as GUIDE.
    const guidePath =
      new URL(guideInviteUrl!).pathname + new URL(guideInviteUrl!).hash;
    await guidePage.goto(guidePath);
    await expect(guidePage.getByRole("heading", { name: "E2E Guide Me Route" })).toBeVisible();
    await expect(guidePage.getByText("Guide Me", { exact: true })).toBeVisible();
    expect(guidePage.url()).not.toContain("#t=");

    await guidePage.getByLabel(/Your Display Name/i).fill("Remote Co-Pilot");
    await guidePage.locator('input[type="checkbox"]').check();
    await guidePage.getByRole("button", { name: "Join Trip Room" }).click();
    await guidePage.waitForURL(new RegExp(`/trip/${roomId}$`));

    await expect(guidePage.getByText(/Co-pilot Guide mode/i)).toBeVisible();

    // 4. Guide taps floating "+ Drop Pin", taps map canvas, enters label, and drops pin.
    await guidePage.getByRole("button", { name: /\+ Drop Pin/i }).click();
    const guideMap = guidePage.getByLabel("Live convoy map");
    await expect(guideMap).toBeVisible();
    await guidePage.waitForTimeout(600);
    await guideMap.click({ position: { x: 240, y: 180 } });

    const guideDrawer = guidePage.getByRole("region", { name: "Guide Me pins" });
    await guideDrawer.getByLabel("Guide pin label").fill("Turn left at gate");
    await guideDrawer.getByRole("button", { name: "Drop Pin" }).click();

    // Verify floating Pins (1/3) pill appears on both Guide and Creator screens (and zero Google Maps buttons).
    const creatorPinsPill = creatorPage.getByRole("button", { name: /Pins \(1\/3\)/i });
    await expect(creatorPinsPill).toBeVisible();
    await creatorPinsPill.click();

    const creatorDrawer = creatorPage.getByRole("region", { name: "Guide Me pins" });
    await expect(creatorDrawer).toContainText("Turn left at gate");
    await expect(creatorPage.getByRole("button", { name: /Open in Google Maps/i })).toHaveCount(0);

    // 5. Guide opens Pins (1/3) and clears the pin -> pill disappears on both screens.
    const guidePinsPill = guidePage.getByRole("button", { name: /Pins \(1\/3\)/i });
    await expect(guidePinsPill).toBeVisible();
    await guidePinsPill.click();
    await guideDrawer.getByRole("button", { name: "Clear" }).click();

    await expect(guidePinsPill).toBeHidden();
    await expect(creatorPinsPill).toBeHidden();

    // 6. Creator opens ••• menu -> End / Kill Room -> 2-step Kill -> 0 rows left in Supabase.
    await creatorPage.getByRole("button", { name: "Trip options" }).click();
    await creatorPage.getByRole("menuitem", { name: "End / Kill Room" }).click();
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
