import crypto from "node:crypto";
import { createRequire } from "node:module";
import path from "node:path";
import { expect, test } from "@playwright/test";
import dotenv from "dotenv";

dotenv.config({ path: path.resolve(process.cwd(), ".env") });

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
const { SignJWT } = apiRequire("jose") as {
  SignJWT: new (payload: Record<string, unknown>) => {
    setProtectedHeader: (h: { alg: string }) => {
      setSubject: (sub: string) => {
        setAudience: (aud: string) => {
          setIssuedAt: () => {
            setExpirationTime: (exp: number) => {
              sign: (key: Uint8Array) => Promise<string>;
            };
          };
        };
      };
    };
  };
};
const { io: ioClient } = apiRequire("socket.io-client") as {
  io: (
    url: string,
    opts: Record<string, unknown>
  ) => {
    on: (ev: string, fn: (...args: unknown[]) => void) => void;
    once: (ev: string, fn: (...args: unknown[]) => void) => void;
    emit: (ev: string, payload?: unknown) => void;
    disconnect: () => void;
  };
};

const createdRoomIds: string[] = [];
let pgPool: InstanceType<typeof Pool> | null = null;

function getDbPool() {
  if (!pgPool) {
    const dbUrl = process.env["DATABASE_URL"];
    if (!dbUrl) throw new Error("DATABASE_URL must be configured in .env for E2E tests.");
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

test("runs SAFE_TRIP Guardian browser flow (labeled #t= invite -> Guardian live view -> advisory alert ack -> EmergencySheet -> revoke & Kill purge)", async ({
  browser,
}) => {
  // 1. Confirm shipped configs/trip_policy.yaml still blocks public SAFE_TRIP creation with 403.
  const blockedRes = await fetch("http://localhost:4000/api/v1/trips", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      mode: "SAFE_TRIP",
      title: "Blocked Until T2.6",
      creatorDisplayName: "Traveler",
    }),
  });
  expect(blockedRes.status).toBe(403);

  // 2. Seed a SAFE_TRIP room + Traveler (CREATOR) directly in Postgres + sign valid participant JWT
  //    so shipped trip_policy.yaml remains completely unchanged while testing the real UI + API stack.
  const jwtSecret = process.env["SESSION_JWT_SECRET"];
  if (!jwtSecret || jwtSecret.length < 32) {
    throw new Error("SESSION_JWT_SECRET must be set in .env to run SAFE_TRIP E2E.");
  }

  const pool = getDbPool();
  const roomId = crypto.randomUUID();
  const creatorId = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + 2 * 60 * 60 * 1000);
  createdRoomIds.push(roomId);

  await pool.query(
    `INSERT INTO trip_rooms (id, mode, title, short_code, status, creator_participant_id, version, expires_at)
     VALUES ($1::uuid, 'SAFE_TRIP', 'E2E Safe Trip Home', NULL, 'ACTIVE', $2::uuid, 1, $3)`,
    [roomId, creatorId, expiresAt]
  );
  await pool.query(
    `INSERT INTO trip_participants (id, room_id, display_name, role, vehicle_type, status, is_online)
     VALUES ($1::uuid, $2::uuid, 'Amina Traveler', 'CREATOR', 'CAR', 'JOINED', true)`,
    [creatorId, roomId]
  );

  const creatorJwt = await new SignJWT({ roomId, role: "CREATOR" })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(creatorId)
    .setAudience("rastalive:participant")
    .setIssuedAt()
    .setExpirationTime(Math.floor(expiresAt.getTime() / 1000))
    .sign(new TextEncoder().encode(jwtSecret));

  const travelerContext = await browser.newContext({
    permissions: ["geolocation", "clipboard-read", "clipboard-write"],
    geolocation: { latitude: 31.520412, longitude: 74.358741, accuracy: 12 },
  });
  const guardianContext = await browser.newContext({
    permissions: ["clipboard-read", "clipboard-write"],
  });

  const travelerPage = await travelerContext.newPage();
  const guardianPage = await guardianContext.newPage();

  // Auto-accept confirmation dialogs (e.g. Revoke guardian confirmation).
  travelerPage.on("dialog", (d) => void d.accept());

  let senderSocket: ReturnType<typeof ioClient> | null = null;

  try {
    // Hydrate Traveler session in localStorage and open /trip/[roomId].
    await travelerPage.goto("/privacy");
    await travelerPage.evaluate(
      ({ rId, pId, token, exp }) => {
        window.localStorage.setItem(
          `rl:room:${rId}`,
          JSON.stringify({
            roomId: rId,
            participantId: pId,
            sessionToken: token,
            role: "CREATOR",
            title: "E2E Safe Trip Home",
            shortCode: null,
            lastSequence: 0,
            expiresAt: exp,
          })
        );
      },
      { rId: roomId, pId: creatorId, token: creatorJwt, exp: expiresAt.toISOString() }
    );
    await travelerPage.goto(`/trip/${roomId}`);
    await expect(travelerPage.getByText("E2E Safe Trip Home")).toBeVisible();

    // 3. Traveler issues a labeled private guardian #t= link ("Abbu") via the Guardians modal.
    await travelerPage.getByRole("button", { name: "Guardians" }).click();
    const shareDialog = travelerPage.getByRole("dialog", { name: "Share trip invite" });
    await expect(shareDialog).toBeVisible();
    await expect(shareDialog.getByText("Private Guardian Links")).toBeVisible();

    await shareDialog.getByLabel(/Guardian Name/i).fill("Abbu");
    await shareDialog.getByRole("button", { name: "Create Private Guardian Link" }).click();

    const guardianInviteUrlEl = shareDialog.getByTestId("guardian-invite-url");
    await expect(guardianInviteUrlEl).toBeVisible();
    const guardianInviteUrl = (await guardianInviteUrlEl.textContent())?.trim() ?? "";
    expect(guardianInviteUrl).toContain("/join#t=");
    await shareDialog.getByRole("button", { name: "Close" }).click();

    // 4. Guardian opens /join#t=<token>, verifies #t= is stripped and Vehicle/Role toggles are hidden.
    const invitePath = new URL(guardianInviteUrl).pathname + new URL(guardianInviteUrl).hash;
    await guardianPage.goto(invitePath);
    await expect(guardianPage.getByRole("heading", { name: "E2E Safe Trip Home" })).toBeVisible();
    await expect(guardianPage.getByText("Safe Trip · Guardian")).toBeVisible();
    expect(guardianPage.url()).not.toContain("#t=");
    await expect(guardianPage.getByRole("button", { name: "Share My Location" })).toHaveCount(0);

    await guardianPage.getByLabel(/Your Display Name/i).fill("Abbu");
    await guardianPage.locator('input[type="checkbox"]').check();
    await guardianPage.getByRole("button", { name: "Join as Guardian" }).click();
    await guardianPage.waitForURL(new RegExp(`/trip/${roomId}$`));

    // Verify Guardian gets clean read-only map (no GPS share CTA, no Flare Alert button).
    await expect(guardianPage.getByRole("button", { name: "Share My Location" })).toHaveCount(0);
    await expect(guardianPage.getByRole("button", { name: /🚨 Alert/i })).toHaveCount(0);

    // 5. Traveler transmits live GPS + low battery (9%) to trigger a real LOW_BATTERY advisory alert.
    senderSocket = ioClient("http://localhost:4000", {
      transports: ["websocket"],
      reconnection: false,
      auth: { token: creatorJwt, roomId },
    });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Sender socket connect timeout")), 8_000);
      senderSocket!.once("trip:state", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    senderSocket.emit("location:update", {
      lat: 31.520412,
      lng: 74.358741,
      accuracyM: 12,
      batteryPct: 9,
      capturedAt: new Date().toISOString(),
      sequence: 1,
    });

    // Guardian sees live battery badge (9%) and calm Low Battery advisory alert card.
    await expect(guardianPage.getByTestId("traveler-battery-badge")).toContainText("9%");
    const alertCard = guardianPage
      .getByRole("status")
      .filter({ hasText: /Low Battery/i });
    await expect(alertCard).toBeVisible();
    await expect(alertCard).toContainText(/check in with traveler/i);

    // 6. Guardian acknowledges the advisory alert.
    await alertCard.getByRole("button", { name: "Acknowledge" }).click();
    await expect(alertCard.getByText("Acknowledged")).toBeVisible();

    // 7. Guardian opens EmergencySheet -> verifies 15/1122/130 links, Copy GPS, and non-dispatch disclaimer.
    await guardianPage.getByRole("button", { name: "Emergency Help" }).click();
    const emergencyDialog = guardianPage.getByRole("dialog", { name: "Emergency Help" });
    await expect(emergencyDialog).toBeVisible();
    await expect(
      emergencyDialog.getByText(
        /DekhoRasta is not an emergency dispatch service and does not automatically contact police or rescue/i
      )
    ).toBeVisible();
    await expect(emergencyDialog.locator('a[href="tel:15"]')).toBeVisible();
    await expect(emergencyDialog.locator('a[href="tel:1122"]')).toBeVisible();
    await expect(emergencyDialog.locator('a[href="tel:130"]')).toBeVisible();
    await expect(emergencyDialog).toContainText("31.520412, 74.358741");

    await emergencyDialog.getByRole("button", { name: "Copy GPS" }).click();
    await expect(emergencyDialog.getByRole("button", { name: "GPS Copied!" })).toBeVisible();
    await emergencyDialog.getByRole("button", { name: "Close" }).click();

    // 8. Traveler revokes Guardian individually via Guardians modal -> Guardian is disconnected & removed.
    await travelerPage.getByRole("button", { name: "Guardians" }).click();
    const manageDialog = travelerPage.getByRole("dialog", { name: "Share trip invite" });
    await expect(manageDialog.getByText("Abbu")).toBeVisible();
    await manageDialog.getByRole("button", { name: "Revoke" }).click();
    await manageDialog.getByRole("button", { name: "Close" }).click();

    await expect(
      guardianPage.getByRole("heading", { name: /You were removed from this trip/i })
    ).toBeVisible();

    // 9. Traveler Kills the room -> 0 rows left in live_locations, safety_alerts, and push_subscriptions.
    await travelerPage.getByRole("button", { name: "Trip options" }).click();
    await travelerPage.getByRole("menuitem", { name: "End / Kill Room" }).click();
    const endDialog = travelerPage.getByRole("dialog", { name: "End or Kill Trip Room" });
    await endDialog.getByRole("button", { name: "Kill Room..." }).click();
    await endDialog.getByRole("button", { name: "Confirm Kill Room Now" }).click();
    await expect(
      travelerPage.getByRole("heading", { name: /Room Killed — Location Data Erased/i })
    ).toBeVisible();

    const [locCount, alertCount, pushCount] = await Promise.all([
      pool.query<{ count: string }>(
        "SELECT COUNT(*)::text AS count FROM live_locations WHERE room_id = $1::uuid",
        [roomId]
      ),
      pool.query<{ count: string }>(
        "SELECT COUNT(*)::text AS count FROM safety_alerts WHERE room_id = $1::uuid",
        [roomId]
      ),
      pool.query<{ count: string }>(
        "SELECT COUNT(*)::text AS count FROM push_subscriptions WHERE room_id = $1::uuid",
        [roomId]
      ),
    ]);

    expect(Number(locCount.rows[0]?.count ?? -1)).toBe(0);
    expect(Number(alertCount.rows[0]?.count ?? -1)).toBe(0);
    expect(Number(pushCount.rows[0]?.count ?? -1)).toBe(0);
  } finally {
    senderSocket?.disconnect();
    await travelerContext.close();
    await guardianContext.close();
  }
});
