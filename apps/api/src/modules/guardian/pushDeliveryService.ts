import crypto from "node:crypto";
import {
  DeletePushSubscriptionBodySchema,
  DeletePushSubscriptionResponseSchema,
  RegisterPushSubscriptionBodySchema,
  RegisterPushSubscriptionResponseSchema,
  type SafetyAlertDto,
} from "@rastalive/contracts";
import type { z } from "zod";
import type { AppConfig } from "../../config";
import type { PrismaClient } from "../../generated/prisma/client";
import { logger } from "../../lib/logger";
import { AppError } from "../../middleware/errorHandler";
import type { EmittedSafetyAlert } from "./guardianAnomalyService";

const ACTIVE_ROOM_STATUSES = new Set<string>(["CREATED", "ACTIVE", "ALERTED"]);
const EXPO_PUSH_API_URL = "https://exp.host/--/api/v2/push/send";
const PUSH_HTTP_TIMEOUT_MS = 8_000;

export interface AdvisoryPushPayload {
  title: string;
  body: string;
  data: {
    type: "SAFETY_ALERT";
    roomId: string;
    alertId: string;
    alertType: SafetyAlertDto["alertType"];
    url: string;
  };
}

export interface WebPushTarget {
  subscriptionId: string;
  endpoint: string;
  p256dh: string;
  authSecret: string;
}

export interface ExpoPushTarget {
  subscriptionId: string;
  expoPushToken: string;
}

export interface PushSendResult {
  ok: boolean;
  /** True when the remote provider reports 404/410 or DeviceNotRegistered so the DB row should be pruned. */
  stale?: boolean;
  skipped?: boolean;
  statusCode?: number;
}

export interface PushDeliveryAdapter {
  sendWebPush(target: WebPushTarget, payload: AdvisoryPushPayload): Promise<PushSendResult>;
  sendExpoPush(target: ExpoPushTarget, payload: AdvisoryPushPayload): Promise<PushSendResult>;
}

/**
 * Builds strictly calm, advisory-only push notification payloads (ADR-010).
 * NEVER includes raw lat/lng coordinates, invite tokens, or short codes.
 */
export function buildAdvisoryPushPayload(emitted: EmittedSafetyAlert): AdvisoryPushPayload {
  const { alert } = emitted;
  const titleByType: Record<SafetyAlertDto["alertType"], string> = {
    OFF_ROUTE: "DekhoRasta · Route Check-In",
    UNPLANNED_STOP: "DekhoRasta · Stop Check-In",
    LOW_BATTERY: "DekhoRasta · Low Battery Advisory",
    SIGNAL_LOST: "DekhoRasta · Signal Check-In",
    MANUAL_EMERGENCY: "DekhoRasta · Emergency Alert",
  };

  return {
    title: titleByType[alert.alertType],
    body: alert.advisoryMessage,
    data: {
      type: "SAFETY_ALERT",
      roomId: alert.roomId,
      alertId: alert.id,
      alertType: alert.alertType,
      url: `/trip/${alert.roomId}`,
    },
  };
}

/**
 * Signs an RFC 8292 VAPID ES256 JWT using built-in Node 24 crypto (zero unapproved dependencies).
 */
export function signVapidJwt(params: {
  endpoint: string;
  vapidPublicKey: string;
  vapidPrivateKey: string;
  vapidSubject: string;
  nowSec?: number;
}): string {
  const parsed = new URL(params.endpoint);
  const audience = `${parsed.protocol}//${parsed.host}`;
  const exp = (params.nowSec ?? Math.floor(Date.now() / 1000)) + 12 * 60 * 60;

  const headerB64 = Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" }), "utf8").toString(
    "base64url"
  );
  const payloadB64 = Buffer.from(
    JSON.stringify({ aud: audience, exp, sub: params.vapidSubject }),
    "utf8"
  ).toString("base64url");
  const signingInput = `${headerB64}.${payloadB64}`;

  const pubBytes = Buffer.from(params.vapidPublicKey, "base64url");
  if (pubBytes.length !== 65 || pubBytes[0] !== 0x04) {
    throw new Error("VAPID_PUBLIC_KEY must be a 65-byte uncompressed P-256 base64url public key");
  }
  const x = pubBytes.subarray(1, 33).toString("base64url");
  const y = pubBytes.subarray(33, 65).toString("base64url");

  const privateKey = crypto.createPrivateKey({
    key: {
      kty: "EC",
      crv: "P-256",
      x,
      y,
      d: params.vapidPrivateKey,
    },
    format: "jwk",
  });

  const signature = crypto.sign("sha256", Buffer.from(signingInput, "utf8"), {
    key: privateKey,
    dsaEncoding: "ieee-p1363",
  });

  return `${signingInput}.${signature.toString("base64url")}`;
}

/**
 * Encrypts a UTF-8 Web Push payload per RFC 8291 (`aes128gcm`) using Node 24 built-in crypto.
 */
export function encryptWebPushPayload(params: {
  payloadJson: string;
  p256dh: string;
  authSecret: string;
}): Buffer {
  const uaPublic = Buffer.from(params.p256dh, "base64url");
  const authSecretBytes = Buffer.from(params.authSecret, "base64url");

  if (uaPublic.length !== 65 || uaPublic[0] !== 0x04) {
    throw new Error("Invalid Web Push p256dh public key");
  }
  if (authSecretBytes.length < 16) {
    throw new Error("Invalid Web Push auth secret");
  }

  const ecdh = crypto.createECDH("prime256v1");
  ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const ecdhSecret = ecdh.computeSecret(uaPublic);
  const salt = crypto.randomBytes(16);

  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0", "utf8"), uaPublic, asPublic]);
  const ikm = Buffer.from(crypto.hkdfSync("sha256", ecdhSecret, authSecretBytes, keyInfo, 32));
  const cek = Buffer.from(
    crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0", "utf8"), 16)
  );
  const nonce = Buffer.from(
    crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0", "utf8"), 12)
  );

  // RFC 8188 final-record padding delimiter (0x02).
  const plaintext = Buffer.concat([Buffer.from(params.payloadJson, "utf8"), Buffer.from([0x02])]);
  const cipher = crypto.createCipheriv("aes-128-gcm", cek, nonce);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();

  const header = Buffer.alloc(16 + 4 + 1 + asPublic.length);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header.writeUInt8(asPublic.length, 20);
  asPublic.copy(header, 21);

  return Buffer.concat([header, encrypted, authTag]);
}

export interface LivePushAdapterOptions {
  vapidPublicKey: string | null;
  vapidPrivateKey: string | null;
  vapidSubject: string | null;
  fetchImpl?: typeof fetch;
}

export class LivePushDeliveryAdapter implements PushDeliveryAdapter {
  private readonly vapidPublicKey: string | null;
  private readonly vapidPrivateKey: string | null;
  private readonly vapidSubject: string;
  private readonly fetchImpl: typeof fetch;
  private loggedMissingVapid = false;

  constructor(options: LivePushAdapterOptions) {
    this.vapidPublicKey = options.vapidPublicKey;
    this.vapidPrivateKey = options.vapidPrivateKey;
    this.vapidSubject = options.vapidSubject ?? "mailto:alerts@dekhorasta.app";
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  public async sendWebPush(
    target: WebPushTarget,
    payload: AdvisoryPushPayload
  ): Promise<PushSendResult> {
    if (!this.vapidPublicKey || !this.vapidPrivateKey) {
      if (!this.loggedMissingVapid) {
        this.loggedMissingVapid = true;
        logger.info(
          { event: "web_push_skipped_vapid_unconfigured" },
          "Web Push delivery skipped because VAPID keys are not configured"
        );
      }
      return { ok: false, skipped: true };
    }

    const body = encryptWebPushPayload({
      payloadJson: JSON.stringify(payload),
      p256dh: target.p256dh,
      authSecret: target.authSecret,
    });
    const jwt = signVapidJwt({
      endpoint: target.endpoint,
      vapidPublicKey: this.vapidPublicKey,
      vapidPrivateKey: this.vapidPrivateKey,
      vapidSubject: this.vapidSubject,
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PUSH_HTTP_TIMEOUT_MS);
    try {
      const res = await this.fetchImpl(target.endpoint, {
        method: "POST",
        headers: {
          Authorization: `vapid t=${jwt}, k=${this.vapidPublicKey}`,
          "Content-Encoding": "aes128gcm",
          "Content-Type": "application/octet-stream",
          TTL: "300",
          Urgency: "high",
        },
        body: new Uint8Array(body),
        signal: controller.signal,
      });

      if (res.ok) {
        return { ok: true, statusCode: res.status };
      }
      if (res.status === 404 || res.status === 410) {
        return { ok: false, stale: true, statusCode: res.status };
      }
      return { ok: false, statusCode: res.status };
    } finally {
      clearTimeout(timer);
    }
  }

  public async sendExpoPush(
    target: ExpoPushTarget,
    payload: AdvisoryPushPayload
  ): Promise<PushSendResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PUSH_HTTP_TIMEOUT_MS);
    try {
      const res = await this.fetchImpl(EXPO_PUSH_API_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          to: target.expoPushToken,
          title: payload.title,
          body: payload.body,
          sound: "default",
          priority: "high",
          data: payload.data,
        }),
        signal: controller.signal,
      });

      if (!res.ok) {
        return { ok: false, statusCode: res.status };
      }

      const json = (await res.json().catch(() => null)) as {
        data?: { status?: string; details?: { error?: string } };
      } | null;

      if (json?.data?.status === "error") {
        const errCode = json.data.details?.error;
        if (errCode === "DeviceNotRegistered") {
          return { ok: false, stale: true, statusCode: res.status };
        }
        return { ok: false, statusCode: res.status };
      }

      return { ok: true, statusCode: res.status };
    } finally {
      clearTimeout(timer);
    }
  }
}

export interface PushNotificationServiceDeps {
  getPrisma: () => PrismaClient;
  config: AppConfig;
  adapter?: PushDeliveryAdapter;
}

export class PushNotificationService {
  private readonly getPrisma: () => PrismaClient;
  private readonly adapter: PushDeliveryAdapter;

  constructor(deps: PushNotificationServiceDeps) {
    this.getPrisma = deps.getPrisma;
    this.adapter =
      deps.adapter ??
      new LivePushDeliveryAdapter({
        vapidPublicKey: deps.config.env.vapidPublicKey,
        vapidPrivateKey: deps.config.env.vapidPrivateKey,
        vapidSubject: deps.config.env.vapidSubject,
      });
  }

  public async registerSubscription(params: {
    roomId: string;
    participantId: string;
    rawBody: unknown;
  }): Promise<z.infer<typeof RegisterPushSubscriptionResponseSchema>> {
    const body = RegisterPushSubscriptionBodySchema.parse(params.rawBody);
    const prisma = this.getPrisma();
    const now = new Date();

    const subscription = await prisma.$transaction(
      async (tx) => {
        const lockedRooms = await tx.$queryRaw<
          Array<{ id: string; status: string; expires_at: Date }>
        >`
          SELECT id, status::text AS status, expires_at
          FROM trip_rooms
          WHERE id = ${params.roomId}::uuid
          FOR SHARE
        `;

        const room = lockedRooms[0];
        if (!room) {
          throw new AppError(404, "TRIP_NOT_FOUND", "Trip room not found.");
        }
        if (!ACTIVE_ROOM_STATUSES.has(room.status) || room.expires_at.getTime() <= now.getTime()) {
          throw new AppError(410, "TRIP_ENDED", "This trip room has ended or expired.");
        }

        const member = await tx.tripParticipant.findFirst({
          where: {
            id: params.participantId,
            roomId: params.roomId,
            status: "JOINED",
          },
          select: { id: true },
        });
        if (!member) {
          throw new AppError(403, "PARTICIPANT_REMOVED", "Participant is no longer in this room.");
        }

        if (body.channel === "WEB_PUSH") {
          const existing = await tx.pushSubscription.findFirst({
            where: {
              participantId: params.participantId,
              endpoint: body.endpoint,
            },
            select: { id: true },
          });

          if (existing) {
            return tx.pushSubscription.update({
              where: { id: existing.id },
              data: {
                roomId: params.roomId,
                p256dh: body.keys.p256dh,
                authSecret: body.keys.auth,
              },
              select: { id: true, channel: true },
            });
          }

          return tx.pushSubscription.create({
            data: {
              roomId: params.roomId,
              participantId: params.participantId,
              channel: "WEB_PUSH",
              endpoint: body.endpoint,
              p256dh: body.keys.p256dh,
              authSecret: body.keys.auth,
            },
            select: { id: true, channel: true },
          });
        }

        const existingExpo = await tx.pushSubscription.findFirst({
          where: {
            participantId: params.participantId,
            expoPushToken: body.expoPushToken,
          },
          select: { id: true },
        });

        if (existingExpo) {
          return tx.pushSubscription.update({
            where: { id: existingExpo.id },
            data: { roomId: params.roomId },
            select: { id: true, channel: true },
          });
        }

        return tx.pushSubscription.create({
          data: {
            roomId: params.roomId,
            participantId: params.participantId,
            channel: "EXPO_PUSH",
            expoPushToken: body.expoPushToken,
          },
          select: { id: true, channel: true },
        });
      },
      { timeout: 15_000 }
    );

    return RegisterPushSubscriptionResponseSchema.parse({
      subscriptionId: subscription.id,
      channel: subscription.channel,
      active: true,
    });
  }

  public async deleteSubscriptions(params: {
    roomId: string;
    participantId: string;
    rawBody: unknown;
  }): Promise<z.infer<typeof DeletePushSubscriptionResponseSchema>> {
    const body = DeletePushSubscriptionBodySchema.parse(params.rawBody ?? {});
    const prisma = this.getPrisma();

    const deleted = await prisma.pushSubscription.deleteMany({
      where: {
        roomId: params.roomId,
        participantId: params.participantId,
        ...(body.subscriptionId ? { id: body.subscriptionId } : {}),
        ...(body.endpoint ? { endpoint: body.endpoint } : {}),
        ...(body.expoPushToken ? { expoPushToken: body.expoPushToken } : {}),
      },
    });

    return DeletePushSubscriptionResponseSchema.parse({
      deletedCount: deleted.count,
    });
  }

  /**
   * Asynchronously delivers calm advisory push notifications to active GUARDIAN subscriptions
   * in the room when a new OPEN safety alert is created. Auto-prunes stale endpoints/tokens.
   */
  public async deliverGuardianAlert(emitted: EmittedSafetyAlert): Promise<void> {
    if (emitted.alert.status !== "OPEN") {
      return;
    }

    const prisma = this.getPrisma();
    const subscriptions = await prisma.pushSubscription.findMany({
      where: {
        roomId: emitted.roomId,
        participant: {
          status: "JOINED",
          role: "GUARDIAN",
        },
      },
      select: {
        id: true,
        channel: true,
        endpoint: true,
        p256dh: true,
        authSecret: true,
        expoPushToken: true,
      },
    });

    if (subscriptions.length === 0) {
      return;
    }

    const payload = buildAdvisoryPushPayload(emitted);
    const staleIds: string[] = [];

    await Promise.allSettled(
      subscriptions.map(async (sub) => {
        try {
          let result: PushSendResult;
          if (sub.channel === "WEB_PUSH" && sub.endpoint && sub.p256dh && sub.authSecret) {
            result = await this.adapter.sendWebPush(
              {
                subscriptionId: sub.id,
                endpoint: sub.endpoint,
                p256dh: sub.p256dh,
                authSecret: sub.authSecret,
              },
              payload
            );
          } else if (sub.channel === "EXPO_PUSH" && sub.expoPushToken) {
            result = await this.adapter.sendExpoPush(
              {
                subscriptionId: sub.id,
                expoPushToken: sub.expoPushToken,
              },
              payload
            );
          } else {
            return;
          }

          if (result.stale) {
            staleIds.push(sub.id);
          }
        } catch (err: unknown) {
          logger.warn(
            {
              event: "guardian_push_send_error",
              roomId: emitted.roomId,
              channel: sub.channel,
              errorName: err instanceof Error ? err.name : "UnknownError",
            },
            "Guardian push delivery attempt failed"
          );
        }
      })
    );

    if (staleIds.length > 0) {
      await prisma.pushSubscription.deleteMany({
        where: { id: { in: staleIds } },
      });
    }
  }
}
