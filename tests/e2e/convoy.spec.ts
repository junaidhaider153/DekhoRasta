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
