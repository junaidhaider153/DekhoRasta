import {
  AcknowledgeSafetyAlertBodySchema,
  AcknowledgeSafetyAlertResponseSchema,
  CreateInviteBodySchema,
  CreateInviteResponseSchema,
  CreateTripBodySchema,
  CreateTripResponseSchema,
  EndTripBodySchema,
  JoinTripBodySchema,
  JoinTripResponseSchema,
  ListInvitesResponseSchema,
  PreviewTripBodySchema,
  PreviewTripResponseSchema,
  RemoveParticipantResponseSchema,
  RevokeInviteResponseSchema,
  SafetyAlertDtoSchema,
  SetTripRouteBodySchema,
  SetTripRouteResponseSchema,
  TripSnapshotSchema,
  type InviteStatus,
  type ParticipantRole,
  type TripMode,
  type TripRoomStatus,
  type TripSnapshot,
} from "@rastalive/contracts";
import { z } from "zod";
import type { AppConfig } from "../../config";
import {
  Prisma,
  type InvitePurpose,
  type PrismaClient,
  type VehicleType,
} from "../../generated/prisma/client";
import { AppError } from "../../middleware/errorHandler";
import { formatGuardianAdvisoryMessage } from "../guardian/guardianAnomalyService";
import {
  buildInviteUrl,
  computeInviteTokenDigest,
  generateInviteToken,
  generateShortCode,
  normalizeShortCode,
  verifyInviteTokenDigest,
} from "../invitation/inviteCrypto";
import { signParticipantJwt } from "../participant/sessionJwt";
import { purgeRoom, type PurgeRoomNotifier } from "./purgeRoom";

const ACTIVE_ROOM_STATUSES = ["CREATED", "ACTIVE", "ALERTED"] as const;
const TERMINAL_ROOM_STATUSES = new Set<string>(["COMPLETED", "EXPIRED", "KILLED"]);
const SHORT_CODE_MAX_RETRIES = 5;

export interface TripRoomServiceDeps {
  getPrisma: () => PrismaClient;
  config: AppConfig;
  getPurgeNotifier?: () => PurgeRoomNotifier | null;
}

type PrismaLike = PrismaClient | Prisma.TransactionClient;

function isRoomEnded(status: string, expiresAt: Date, now: Date): boolean {
  return TERMINAL_ROOM_STATUSES.has(status) || expiresAt.getTime() <= now.getTime();
}

function isShortCodeUniqueCollision(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: string; meta?: { target?: unknown } };
  if (e.code === "P2002" || e.code === "23505") {
    return true;
  }
  return false;
}

/**
 * Derives authoritative participant role strictly from invite purpose.
 * GUIDE and GUARDIAN are NEVER client-selectable; GENERAL_JOIN/short-code caps at TRAVELER/VIEWER.
 */
export function deriveRoleFromInvitePurpose(
  purpose: InvitePurpose,
  requestedRole: "TRAVELER" | "VIEWER"
): ParticipantRole {
  if (purpose === "GUIDE_JOIN") return "GUIDE";
  if (purpose === "SAFE_TRIP_GUARDIAN") return "GUARDIAN";
  return requestedRole === "VIEWER" ? "VIEWER" : "TRAVELER";
}

export class TripRoomService {
  private readonly getPrisma: () => PrismaClient;
  private readonly config: AppConfig;
  private readonly getPurgeNotifier: () => PurgeRoomNotifier | null;

  constructor(deps: TripRoomServiceDeps) {
    this.getPrisma = deps.getPrisma;
    this.config = deps.config;
    this.getPurgeNotifier = deps.getPurgeNotifier ?? (() => null);
  }

  public async buildTripSnapshot(
    db: PrismaLike,
    roomId: string,
    callerRole: ParticipantRole
  ): Promise<TripSnapshot> {
    const now = new Date();
    const room = await db.tripRoom.findUnique({
      where: { id: roomId },
      include: {
        participants: {
          where: { status: "JOINED" },
          orderBy: { joinedAt: "asc" },
          include: { liveLocation: true },
        },
        roadFlares: {
          where: { status: "ACTIVE", expiresAt: { gt: now } },
          orderBy: { createdAt: "desc" },
          include: { participant: { select: { displayName: true } } },
        },
        guideWaypoints: {
          where: { active: true, expiresAt: { gt: now } },
          orderBy: { createdAt: "asc" },
        },
        safetyAlerts: {
          where: { status: { in: ["OPEN", "ACKNOWLEDGED"] } },
          orderBy: { createdAt: "desc" },
        },
      },
    });

    if (!room) {
      throw new AppError(404, "TRIP_NOT_FOUND", "Trip room not found.");
    }

    const viewerCount = room.participants.filter(
      (p) => p.isOnline && (p.role === "VIEWER" || p.role === "GUARDIAN")
    ).length;

    // Short code is visible ONLY to the CREATOR and NEVER in SAFE_TRIP rooms (TDD §2.3a / ADR-007).
    const visibleShortCode =
      room.mode !== "SAFE_TRIP" && callerRole === "CREATOR" ? room.shortCode : null;

    const destination =
      room.destinationLabel !== null &&
      room.destinationLat !== null &&
      room.destinationLng !== null
        ? {
            label: room.destinationLabel,
            lat: room.destinationLat,
            lng: room.destinationLng,
          }
        : null;

    return TripSnapshotSchema.parse({
      roomId: room.id,
      mode: room.mode,
      title: room.title,
      shortCode: visibleShortCode,
      status: room.status,
      version: room.version,
      destination,
      viewerCount,
      participants: room.participants.map((p) => ({
        id: p.id,
        displayName: p.displayName,
        role: p.role,
        vehicleType: p.vehicleType,
        vehicleInfo: p.vehicleInfo,
        isOnline: p.isOnline,
        lastSeenAt: p.lastSeenAt.toISOString(),
        location: p.liveLocation
          ? {
              participantId: p.liveLocation.participantId,
              lat: p.liveLocation.lat,
              lng: p.liveLocation.lng,
              accuracyM: p.liveLocation.accuracyM,
              speedMps: p.liveLocation.speedMps,
              headingDeg: p.liveLocation.headingDeg,
              batteryPct: p.liveLocation.batteryPct,
              sequence: p.liveLocation.sequence,
              capturedAt: p.liveLocation.capturedAt.toISOString(),
              receivedAt: p.liveLocation.receivedAt.toISOString(),
            }
          : null,
      })),
      activeFlares: room.roadFlares.map((f) => ({
        id: f.id,
        roomId: f.roomId,
        participantId: f.participantId,
        displayName: f.participant.displayName,
        flareType: f.flareType,
        lat: f.lat,
        lng: f.lng,
        note: f.note,
        status: f.status,
        createdAt: f.createdAt.toISOString(),
        expiresAt: f.expiresAt.toISOString(),
      })),
      activeGuidePins: room.guideWaypoints.map((pin) => ({
        id: pin.id,
        roomId: pin.roomId,
        createdById: pin.createdById,
        label: pin.label,
        lat: pin.lat,
        lng: pin.lng,
        active: pin.active,
        createdAt: pin.createdAt.toISOString(),
        expiresAt: pin.expiresAt.toISOString(),
      })),
      activeSafetyAlerts: room.safetyAlerts.map((a) => ({
        id: a.id,
        roomId: a.roomId,
        participantId: a.participantId,
        alertType: a.alertType,
        status: a.status,
        advisoryMessage: formatGuardianAdvisoryMessage(a.alertType),
        createdAt: a.createdAt.toISOString(),
      })),
      expiresAt: room.expiresAt.toISOString(),
      serverTime: now.toISOString(),
    });
  }

  public async createTrip(rawBody: unknown): Promise<z.infer<typeof CreateTripResponseSchema>> {
    if (this.config.env.tripCreationDisabled) {
      throw new AppError(429, "RATE_LIMITED", "Trip creation is temporarily paused.");
    }

    const body = CreateTripBodySchema.parse(rawBody);
    const { room: roomPolicy, capacity_initial_caps: caps, credentials } = this.config.tripPolicy;

    // Enforce enabled_modes from configs/trip_policy.yaml (ADR-016: SAFE_TRIP blocked until Phase 2).
    if (!roomPolicy.enabled_modes.includes(body.mode)) {
      throw new AppError(
        403,
        "MODE_NOT_AVAILABLE",
        `Trip mode "${body.mode}" is not currently enabled.`
      );
    }

    if (body.ttlHours > roomPolicy.max_ttl_hours) {
      throw new AppError(
        400,
        "VALIDATION_ERROR",
        `ttlHours cannot exceed ${roomPolicy.max_ttl_hours} hours.`
      );
    }

    const prisma = this.getPrisma();
    const now = new Date();
    const activeRoomsCount = await prisma.tripRoom.count({
      where: {
        status: { in: [...ACTIVE_ROOM_STATUSES] },
        expiresAt: { gt: now },
      },
    });
    if (activeRoomsCount >= caps.max_active_rooms) {
      throw new AppError(429, "RATE_LIMITED", "Maximum active trip room capacity reached.");
    }

    const isSafeTrip = body.mode === "SAFE_TRIP";
    const allowShortCode =
      !isSafeTrip && roomPolicy.short_code_allowed_modes.includes(body.mode);
    const expiresAt = new Date(now.getTime() + body.ttlHours * 60 * 60 * 1000);
    // SAFE_TRIP uses ONLY individual per-guardian invites issued via POST /invitations (ADR-007).
    const rawInviteToken = isSafeTrip ? null : generateInviteToken(roomPolicy.invite_token_bytes);
    const tokenDigest = rawInviteToken
      ? computeInviteTokenDigest(rawInviteToken, this.config.env.inviteHmacSecret)
      : null;

    let lastCollisionErr: unknown = null;
    for (let attempt = 0; attempt < SHORT_CODE_MAX_RETRIES; attempt += 1) {
      const shortCode = allowShortCode
        ? generateShortCode(roomPolicy.short_code_alphabet, roomPolicy.short_code_length)
        : null;

      try {
        const created = await prisma.$transaction(async (tx) => {
          const room = await tx.tripRoom.create({
            data: {
              mode: body.mode,
              title: body.title,
              shortCode,
              status: "ACTIVE",
              destinationLabel: body.destination?.label ?? null,
              destinationLat: body.destination?.lat ?? null,
              destinationLng: body.destination?.lng ?? null,
              aiCopilotEnabled: false,
              version: 1,
              expiresAt,
            },
          });

          const creator = await tx.tripParticipant.create({
            data: {
              roomId: room.id,
              displayName: body.creatorDisplayName,
              role: "CREATOR",
              vehicleType: body.vehicleType,
              vehicleInfo: body.vehicleInfo ?? null,
              status: "JOINED",
              isOnline: false, // only a live connection marks a member online
            },
          });

          await tx.tripRoom.update({
            where: { id: room.id },
            data: { creatorParticipantId: creator.id },
          });

          if (tokenDigest !== null) {
            await tx.tripInvite.create({
              data: {
                roomId: room.id,
                purpose: "GENERAL_JOIN",
                tokenDigest,
                issuedById: creator.id,
                expiresAt,
              },
            });
          }

          await tx.roomAuditEvent.create({
            data: {
              roomId: room.id,
              actorId: creator.id,
              action: "ROOM_CREATED",
              metadataRedacted: { mode: body.mode },
            },
          });

          const snapshot = await this.buildTripSnapshot(tx, room.id, "CREATOR");
          return { room, creator, snapshot };
        });

        const sessionToken = await signParticipantJwt(
          {
            participantId: created.creator.id,
            roomId: created.room.id,
            role: "CREATOR",
            expiresAt: created.room.expiresAt,
            maxTtlHours: credentials.participant_jwt_ttl_hours,
          },
          this.config.env.sessionJwtSecret
        );

        const inviteUrl = rawInviteToken
          ? buildInviteUrl(this.config.env.publicWebUrl, rawInviteToken)
          : null;

        return CreateTripResponseSchema.parse({
          roomId: created.room.id,
          participantId: created.creator.id,
          sessionToken,
          shortCode: created.room.shortCode,
          inviteUrl,
          snapshot: created.snapshot,
        });
      } catch (err) {
        if (allowShortCode && isShortCodeUniqueCollision(err)) {
          lastCollisionErr = err;
          continue;
        }
        throw err;
      }
    }

    throw lastCollisionErr ?? new AppError(500, "INTERNAL_ERROR", "Unable to allocate short code.");
  }

  public async previewTrip(rawBody: unknown): Promise<z.infer<typeof PreviewTripResponseSchema>> {
    const body = PreviewTripBodySchema.parse(rawBody);
    const prisma = this.getPrisma();
    const now = new Date();

    if (body.inviteToken) {
      const digest = computeInviteTokenDigest(
        body.inviteToken,
        this.config.env.inviteHmacSecret
      );
      const invite = await prisma.tripInvite.findUnique({
        where: { tokenDigest: digest },
        include: {
          room: {
            select: {
              mode: true,
              title: true,
              status: true,
              expiresAt: true,
            },
          },
        },
      });

      if (
        !invite ||
        !verifyInviteTokenDigest(
          body.inviteToken,
          invite.tokenDigest,
          this.config.env.inviteHmacSecret
        )
      ) {
        throw new AppError(401, "INVITE_INVALID", "Invite link is invalid.");
      }

      if (isRoomEnded(invite.room.status, invite.room.expiresAt, now)) {
        throw new AppError(410, "TRIP_ENDED", "This trip room has ended or expired.");
      }

      if (
        invite.revokedAt !== null ||
        invite.expiresAt.getTime() <= now.getTime() ||
        (invite.useLimit !== null && invite.useCount >= invite.useLimit)
      ) {
        throw new AppError(401, "INVITE_INVALID", "Invite link has expired or been revoked.");
      }

      return PreviewTripResponseSchema.parse({
        mode: invite.room.mode,
        title: invite.room.title,
        expiresAt: invite.room.expiresAt.toISOString(),
        serverTime: now.toISOString(),
      });
    }

    const normalizedCode = normalizeShortCode(body.shortCode ?? "");
    const room = await prisma.tripRoom.findFirst({
      where: {
        shortCode: normalizedCode,
        status: { in: [...ACTIVE_ROOM_STATUSES] },
      },
      select: {
        mode: true,
        title: true,
        status: true,
        expiresAt: true,
      },
    });

    if (!room) {
      throw new AppError(404, "TRIP_NOT_FOUND", "No active trip found for this short code.");
    }

    if (room.mode === "SAFE_TRIP") {
      throw new AppError(
        403,
        "SHORT_CODE_FORBIDDEN",
        "Safe Trip rooms do not support short codes."
      );
    }

    if (isRoomEnded(room.status, room.expiresAt, now)) {
      throw new AppError(410, "TRIP_ENDED", "This trip room has ended or expired.");
    }

    return PreviewTripResponseSchema.parse({
      mode: room.mode,
      title: room.title,
      expiresAt: room.expiresAt.toISOString(),
      serverTime: now.toISOString(),
    });
  }

  public async joinTrip(rawBody: unknown): Promise<z.infer<typeof JoinTripResponseSchema>> {
    const body = JoinTripBodySchema.parse(rawBody);
    const prisma = this.getPrisma();
    const { capacity_initial_caps: caps, credentials } = this.config.tripPolicy;

    const joined = await prisma.$transaction(
      async (tx) => {
        const now = new Date();
        let targetRoomId: string;
        let inviteId: string | null = null;
        let normalizedCode: string | null = null;

        if (body.inviteToken) {
          const digest = computeInviteTokenDigest(
            body.inviteToken,
            this.config.env.inviteHmacSecret
          );
          const inviteLookup = await tx.tripInvite.findUnique({
            where: { tokenDigest: digest },
            select: { id: true, roomId: true, tokenDigest: true },
          });

          if (
            !inviteLookup ||
            !verifyInviteTokenDigest(
              body.inviteToken,
              inviteLookup.tokenDigest,
              this.config.env.inviteHmacSecret
            )
          ) {
            throw new AppError(401, "INVITE_INVALID", "Invite link is invalid.");
          }

          targetRoomId = inviteLookup.roomId;
          inviteId = inviteLookup.id;
        } else {
          normalizedCode = normalizeShortCode(body.shortCode ?? "");
          const roomLookup = await tx.tripRoom.findFirst({
            where: {
              shortCode: normalizedCode,
              status: { in: [...ACTIVE_ROOM_STATUSES] },
            },
            select: { id: true },
          });

          if (!roomLookup) {
            throw new AppError(404, "TRIP_NOT_FOUND", "No active trip found for this short code.");
          }

          targetRoomId = roomLookup.id;
        }

        // Acquire row-level FOR UPDATE lock on the trip_rooms row so concurrent joins cannot exceed capacity.
        const lockedRooms = await tx.$queryRaw<
          Array<{
            id: string;
            mode: TripMode;
            status: TripRoomStatus;
            expires_at: Date;
            short_code: string | null;
          }>
        >`
          SELECT id, mode, status, expires_at, short_code
          FROM trip_rooms
          WHERE id = ${targetRoomId}::uuid
          FOR UPDATE
        `;

        const lockedRoom = lockedRooms[0];
        if (!lockedRoom) {
          throw new AppError(404, "TRIP_NOT_FOUND", "Trip room not found.");
        }

        if (isRoomEnded(lockedRoom.status, lockedRoom.expires_at, now)) {
          throw new AppError(410, "TRIP_ENDED", "This trip room has ended or expired.");
        }

        let effectivePurpose: InvitePurpose = "GENERAL_JOIN";

        if (inviteId !== null) {
          const lockedInvites = await tx.$queryRaw<
            Array<{
              id: string;
              purpose: InvitePurpose;
              use_limit: number | null;
              use_count: number;
              expires_at: Date;
              revoked_at: Date | null;
            }>
          >`
            SELECT id, purpose, use_limit, use_count, expires_at, revoked_at
            FROM trip_invites
            WHERE id = ${inviteId}::uuid
            FOR UPDATE
          `;

          const lockedInvite = lockedInvites[0];
          if (
            !lockedInvite ||
            lockedInvite.revoked_at !== null ||
            lockedInvite.expires_at.getTime() <= now.getTime() ||
            (lockedInvite.use_limit !== null && lockedInvite.use_count >= lockedInvite.use_limit)
          ) {
            throw new AppError(401, "INVITE_INVALID", "Invite link has expired or been revoked.");
          }

          effectivePurpose = lockedInvite.purpose;
        } else {
          if (lockedRoom.mode === "SAFE_TRIP") {
            throw new AppError(
              403,
              "SHORT_CODE_FORBIDDEN",
              "Safe Trip rooms require a private invite link and do not support short codes."
            );
          }
          if (lockedRoom.short_code !== normalizedCode) {
            throw new AppError(401, "INVITE_INVALID", "Short code is no longer valid.");
          }
        }

        // Authoritative role derived strictly from invite purpose (never client-escalated).
        const role = deriveRoleFromInvitePurpose(effectivePurpose, body.requestedRole);

        // Enforce capacity under the FOR UPDATE lock on trip_rooms.
        const activeMembers = await tx.tripParticipant.findMany({
          where: { roomId: lockedRoom.id, status: "JOINED" },
          select: { role: true },
        });

        if (role === "VIEWER") {
          const viewers = activeMembers.filter((m) => m.role === "VIEWER").length;
          if (viewers >= caps.max_viewers_per_room) {
            throw new AppError(
              409,
              "ROOM_CAPACITY_REACHED",
              "Maximum viewer capacity reached for this room."
            );
          }
        } else if (role === "GUARDIAN") {
          const guardians = activeMembers.filter((m) => m.role === "GUARDIAN").length;
          if (guardians >= caps.safe_trip_max_guardians) {
            throw new AppError(
              409,
              "ROOM_CAPACITY_REACHED",
              "Maximum guardian capacity reached for this room."
            );
          }
        } else if (role === "GUIDE") {
          const guides = activeMembers.filter((m) => m.role === "GUIDE").length;
          if (guides >= 1) {
            throw new AppError(
              409,
              "ROOM_CAPACITY_REACHED",
              "This room already has an active guide."
            );
          }
        } else {
          const maxSenders =
            lockedRoom.mode === "CONVOY"
              ? caps.convoy_max_senders
              : lockedRoom.mode === "GUIDE_ME"
                ? caps.guide_me_max_senders
                : caps.safe_trip_max_senders;
          const senders = activeMembers.filter(
            (m) => m.role === "CREATOR" || m.role === "TRAVELER"
          ).length;
          if (senders >= maxSenders) {
            throw new AppError(
              409,
              "ROOM_CAPACITY_REACHED",
              "Maximum active sender capacity reached for this room."
            );
          }
        }

        if (inviteId !== null) {
          await tx.tripInvite.update({
            where: { id: inviteId },
            data: { useCount: { increment: 1 } },
          });
        }

        const participant = await tx.tripParticipant.create({
          data: {
            roomId: lockedRoom.id,
            displayName: body.displayName,
            role,
            vehicleType: body.vehicleType,
            vehicleInfo: body.vehicleInfo ?? null,
            status: "JOINED",
            isOnline: false, // only a live connection marks a member online
            inviteId,
          },
        });

        await tx.tripRoom.update({
          where: { id: lockedRoom.id },
          data: { version: { increment: 1 } },
        });

        const snapshot = await this.buildTripSnapshot(tx, lockedRoom.id, role);
        return {
          roomId: lockedRoom.id,
          expiresAt: lockedRoom.expires_at,
          participant,
          snapshot,
        };
      },
      { timeout: 15_000 }
    );

    const sessionToken = await signParticipantJwt(
      {
        participantId: joined.participant.id,
        roomId: joined.roomId,
        role: joined.participant.role,
        expiresAt: joined.expiresAt,
        maxTtlHours: credentials.participant_jwt_ttl_hours,
      },
      this.config.env.sessionJwtSecret
    );

    return JoinTripResponseSchema.parse({
      roomId: joined.roomId,
      participantId: joined.participant.id,
      sessionToken,
      snapshot: joined.snapshot,
    });
  }

  public async getTripState(roomId: string, callerRole: ParticipantRole): Promise<TripSnapshot> {
    const prisma = this.getPrisma();
    return this.buildTripSnapshot(prisma, roomId, callerRole);
  }

  public async endTrip(params: {
    roomId: string;
    participantId: string;
    role: ParticipantRole;
    rawBody: unknown;
  }): Promise<{ roomId: string; status: "COMPLETED" | "KILLED"; endedAt: string }> {
    const body = EndTripBodySchema.parse(params.rawBody);
    const prisma = this.getPrisma();

    const roomMeta = await prisma.tripRoom.findUnique({
      where: { id: params.roomId },
      select: { mode: true },
    });
    if (!roomMeta) {
      throw new AppError(404, "TRIP_NOT_FOUND", "Trip room not found.");
    }

    const canEnd =
      params.role === "CREATOR" || (roomMeta.mode === "SAFE_TRIP" && params.role === "TRAVELER");
    if (!canEnd) {
      throw new AppError(
        403,
        "FORBIDDEN",
        "Only the trip creator can complete or kill this room."
      );
    }

    const reason = body.action === "KILL" ? "KILLED" : "COMPLETED";
    const result = await purgeRoom({
      getPrisma: this.getPrisma,
      roomId: params.roomId,
      reason,
      actorId: params.participantId,
      notifier: this.getPurgeNotifier(),
    });

    if (result.notFound) {
      throw new AppError(404, "TRIP_NOT_FOUND", "Trip room not found.");
    }

    return {
      roomId: result.roomId,
      status: result.status === "KILLED" ? "KILLED" : "COMPLETED",
      endedAt: result.endedAt,
    };
  }

  /**
   * Allocates a new 6-char short code on a locked trip_rooms row with collision retry
   * against uq_active_trip_short_code, guaranteeing a different code from priorShortCode.
   */
  private async rotateRoomShortCodeTx(
    tx: Prisma.TransactionClient,
    roomId: string,
    priorShortCode: string | null
  ): Promise<string> {
    const { short_code_alphabet: alphabet, short_code_length: length } =
      this.config.tripPolicy.room;

    for (let attempt = 0; attempt < SHORT_CODE_MAX_RETRIES; attempt += 1) {
      let candidate = generateShortCode(alphabet, length);
      if (priorShortCode && candidate === priorShortCode) {
        candidate = generateShortCode(alphabet, length);
      }

      // Check collision before updating inside the transaction (so Postgres tx does not abort).
      const collision = await tx.tripRoom.findFirst({
        where: {
          shortCode: candidate,
          status: { in: [...ACTIVE_ROOM_STATUSES] },
          id: { not: roomId },
        },
        select: { id: true },
      });
      if (collision) {
        continue;
      }

      await tx.tripRoom.update({
        where: { id: roomId },
        data: { shortCode: candidate },
      });
      return candidate;
    }

    throw new AppError(500, "INTERNAL_ERROR", "Unable to rotate unique short code.");
  }

  public async removeOrLeaveParticipant(params: {
    roomId: string;
    actorParticipantId: string;
    actorRole: ParticipantRole;
    targetParticipantId: string;
  }): Promise<z.infer<typeof RemoveParticipantResponseSchema>> {
    const parsedTarget = z.string().uuid().safeParse(params.targetParticipantId);
    if (!parsedTarget.success) {
      throw new AppError(400, "VALIDATION_ERROR", "Invalid participant ID.");
    }
    const targetPid = parsedTarget.data;

    const isSelf = params.actorParticipantId === targetPid;
    if (isSelf && params.actorRole === "CREATOR") {
      throw new AppError(
        403,
        "FORBIDDEN",
        "Trip creators cannot leave their own room; use Complete Trip or Kill Room instead."
      );
    }

    if (!isSelf && params.actorRole !== "CREATOR") {
      throw new AppError(
        403,
        "FORBIDDEN",
        "Only the trip creator can remove another participant."
      );
    }

    const action: "LEFT" | "REMOVED" = isSelf ? "LEFT" : "REMOVED";
    const prisma = this.getPrisma();
    const { room: roomPolicy } = this.config.tripPolicy;
    const now = new Date();
    const nowIso = now.toISOString();

    const txResult = await prisma.$transaction(
      async (tx) => {
        const lockedRooms = await tx.$queryRaw<
          Array<{
            id: string;
            mode: TripMode;
            status: TripRoomStatus;
            version: number;
            expires_at: Date;
            short_code: string | null;
          }>
        >`
          SELECT id, mode::text AS mode, status::text AS status, version, expires_at, short_code
          FROM trip_rooms
          WHERE id = ${params.roomId}::uuid
          FOR UPDATE
        `;

        const room = lockedRooms[0];
        if (!room) {
          throw new AppError(404, "TRIP_NOT_FOUND", "Trip room not found.");
        }
        if (isRoomEnded(room.status, room.expires_at, now)) {
          throw new AppError(410, "TRIP_ENDED", "This trip room has ended or expired.");
        }

        const lockedTargets = await tx.$queryRaw<
          Array<{
            id: string;
            display_name: string;
            role: ParticipantRole;
            vehicle_type: VehicleType;
            status: string;
            invite_id: string | null;
          }>
        >`
          SELECT id, display_name, role::text AS role, vehicle_type::text AS vehicle_type, status::text AS status, invite_id
          FROM trip_participants
          WHERE id = ${targetPid}::uuid
            AND room_id = ${params.roomId}::uuid
          FOR UPDATE
        `;

        const target = lockedTargets[0];
        if (!target) {
          throw new AppError(403, "FORBIDDEN", "Participant does not belong to this room.");
        }
        if (target.role === "CREATOR") {
          throw new AppError(
            403,
            "FORBIDDEN",
            "Trip creators cannot be removed; use Complete Trip or Kill Room instead."
          );
        }
        if (target.status !== "JOINED") {
          throw new AppError(404, "TRIP_NOT_FOUND", "Participant is no longer in this room.");
        }

        const nextVersion = room.version + 1;

        await tx.tripParticipant.update({
          where: { id: target.id },
          data: {
            status: action,
            isOnline: false,
            leftAt: now,
            lastSeenAt: now,
          },
        });

        await tx.$executeRaw`
          DELETE FROM live_locations
          WHERE participant_id = ${target.id}::uuid
            AND room_id = ${params.roomId}::uuid
        `;

        await tx.$executeRaw`
          DELETE FROM push_subscriptions
          WHERE participant_id = ${target.id}::uuid
            AND room_id = ${params.roomId}::uuid
        `;

        await tx.tripRoom.update({
          where: { id: params.roomId },
          data: { version: nextVersion },
        });

        let rotatedInvite: z.infer<typeof CreateInviteResponseSchema> | null = null;

        if (action === "REMOVED" && room.mode === "SAFE_TRIP") {
          // SAFE_TRIP isolation: revoke ONLY this removed guardian's own invite (never touch other guardians).
          if (target.invite_id) {
            await tx.tripInvite.updateMany({
              where: {
                id: target.invite_id,
                roomId: params.roomId,
                revokedAt: null,
              },
              data: { revokedAt: now },
            });
          }
        } else if (action === "REMOVED" && room.mode !== "SAFE_TRIP") {
          // Anti-stalking invariant (ADR-015): removing a CONVOY/GUIDE_ME member rotates general invite + short code.
          await tx.tripInvite.updateMany({
            where: {
              roomId: params.roomId,
              purpose: "GENERAL_JOIN",
              revokedAt: null,
            },
            data: { revokedAt: now },
          });

          const rawToken = generateInviteToken(roomPolicy.invite_token_bytes);
          const tokenDigest = computeInviteTokenDigest(
            rawToken,
            this.config.env.inviteHmacSecret
          );

          const newInvite = await tx.tripInvite.create({
            data: {
              roomId: params.roomId,
              purpose: "GENERAL_JOIN",
              tokenDigest,
              issuedById: params.actorParticipantId,
              expiresAt: room.expires_at,
            },
          });

          const allowShortCode = roomPolicy.short_code_allowed_modes.includes(room.mode);
          const nextShortCode = allowShortCode
            ? await this.rotateRoomShortCodeTx(tx, params.roomId, room.short_code)
            : null;

          rotatedInvite = CreateInviteResponseSchema.parse({
            inviteId: newInvite.id,
            inviteUrl: buildInviteUrl(this.config.env.publicWebUrl, rawToken),
            shortCode: nextShortCode,
          });
        }

        await tx.roomAuditEvent.create({
          data: {
            roomId: params.roomId,
            actorId: params.actorParticipantId,
            action: action === "REMOVED" ? "PARTICIPANT_REMOVED" : "PARTICIPANT_LEFT",
            metadataRedacted: { rotated: Boolean(rotatedInvite) },
          },
        });

        return {
          target,
          nextVersion,
          rotatedInvite,
        };
      },
      { timeout: 15_000 }
    );

    const notifier = this.getPurgeNotifier();
    if (notifier) {
      await notifier.notifyParticipantRemoved({
        roomId: params.roomId,
        participantId: txResult.target.id,
        displayName: txResult.target.display_name,
        role: txResult.target.role,
        vehicleType: txResult.target.vehicle_type,
        action,
        roomStateVersion: txResult.nextVersion,
        serverTimestamp: nowIso,
      });
    }

    return RemoveParticipantResponseSchema.parse({
      removedParticipantId: txResult.target.id,
      action,
      rotatedInvite: txResult.rotatedInvite,
    });
  }

  public async createOrRotateInvite(params: {
    roomId: string;
    actorParticipantId: string;
    actorRole: ParticipantRole;
    rawBody: unknown;
  }): Promise<z.infer<typeof CreateInviteResponseSchema>> {
    const body = CreateInviteBodySchema.parse(params.rawBody);
    const prisma = this.getPrisma();
    const { room: roomPolicy } = this.config.tripPolicy;
    const now = new Date();

    return prisma.$transaction(
      async (tx) => {
        const lockedRooms = await tx.$queryRaw<
          Array<{
            id: string;
            mode: TripMode;
            status: TripRoomStatus;
            version: number;
            expires_at: Date;
            short_code: string | null;
          }>
        >`
          SELECT id, mode::text AS mode, status::text AS status, version, expires_at, short_code
          FROM trip_rooms
          WHERE id = ${params.roomId}::uuid
          FOR UPDATE
        `;

        const room = lockedRooms[0];
        if (!room) {
          throw new AppError(404, "TRIP_NOT_FOUND", "Trip room not found.");
        }
        if (isRoomEnded(room.status, room.expires_at, now)) {
          throw new AppError(410, "TRIP_ENDED", "This trip room has ended or expired.");
        }

        const canManageInvites =
          params.actorRole === "CREATOR" ||
          (room.mode === "SAFE_TRIP" && params.actorRole === "TRAVELER");
        if (!canManageInvites) {
          throw new AppError(
            403,
            "FORBIDDEN",
            "Only the trip creator can create or rotate invitations."
          );
        }

        if (body.purpose === "SAFE_TRIP_GUARDIAN" && room.mode !== "SAFE_TRIP") {
          throw new AppError(
            400,
            "VALIDATION_ERROR",
            "Guardian invites are only supported in SAFE_TRIP rooms."
          );
        }
        if (room.mode === "SAFE_TRIP" && body.purpose !== "SAFE_TRIP_GUARDIAN") {
          throw new AppError(
            400,
            "VALIDATION_ERROR",
            "SAFE_TRIP rooms only support individual SAFE_TRIP_GUARDIAN invitations."
          );
        }
        if (body.purpose === "GUIDE_JOIN" && room.mode !== "GUIDE_ME") {
          throw new AppError(
            400,
            "VALIDATION_ERROR",
            "Guide invites are only supported in GUIDE_ME rooms."
          );
        }
        if (body.purpose === "SAFE_TRIP_GUARDIAN" && body.rotate) {
          throw new AppError(
            400,
            "VALIDATION_ERROR",
            "Guardian links are individually managed; use DELETE /invitations/:inviteId to revoke one guardian without affecting others."
          );
        }
        if (
          body.purpose === "SAFE_TRIP_GUARDIAN" &&
          body.useLimit !== undefined &&
          body.useLimit !== 1
        ) {
          throw new AppError(
            400,
            "VALIDATION_ERROR",
            "SAFE_TRIP guardian invite links are strictly single-use (useLimit = 1)."
          );
        }

        if (body.rotate) {
          await tx.tripInvite.updateMany({
            where: {
              roomId: params.roomId,
              purpose: body.purpose,
              revokedAt: null,
            },
            data: { revokedAt: now },
          });
        }

        const rawToken = generateInviteToken(roomPolicy.invite_token_bytes);
        const tokenDigest = computeInviteTokenDigest(
          rawToken,
          this.config.env.inviteHmacSecret
        );

        // Enforce single-use (useLimit = 1) on SAFE_TRIP_GUARDIAN links so one link cannot admit multiple strangers.
        const effectiveUseLimit =
          body.purpose === "SAFE_TRIP_GUARDIAN" ? 1 : (body.useLimit ?? null);

        const invite = await tx.tripInvite.create({
          data: {
            roomId: params.roomId,
            purpose: body.purpose,
            label: body.label ?? null,
            tokenDigest,
            issuedById: params.actorParticipantId,
            useLimit: effectiveUseLimit,
            expiresAt: room.expires_at,
          },
        });

        let shortCode: string | null = room.short_code;
        if (
          body.rotate &&
          body.purpose === "GENERAL_JOIN" &&
          room.mode !== "SAFE_TRIP" &&
          roomPolicy.short_code_allowed_modes.includes(room.mode)
        ) {
          shortCode = await this.rotateRoomShortCodeTx(tx, params.roomId, room.short_code);
        } else if (room.mode === "SAFE_TRIP" || body.purpose !== "GENERAL_JOIN") {
          shortCode = null;
        }

        await tx.tripRoom.update({
          where: { id: params.roomId },
          data: { version: { increment: 1 } },
        });

        await tx.roomAuditEvent.create({
          data: {
            roomId: params.roomId,
            actorId: params.actorParticipantId,
            action: body.rotate ? "INVITE_ROTATED" : "INVITE_CREATED",
            metadataRedacted: { purpose: body.purpose, rotated: body.rotate },
          },
        });

        return CreateInviteResponseSchema.parse({
          inviteId: invite.id,
          inviteUrl: buildInviteUrl(this.config.env.publicWebUrl, rawToken),
          shortCode,
        });
      },
      { timeout: 15_000 }
    );
  }

  /**
   * Lists safe invitation metadata for a trip room (CREATOR only; omits tokenDigest & raw tokens).
   */
  public async listInvitations(params: {
    roomId: string;
    actorRole: ParticipantRole;
  }): Promise<z.infer<typeof ListInvitesResponseSchema>> {
    if (params.actorRole !== "CREATOR") {
      throw new AppError(
        403,
        "FORBIDDEN",
        "Only the trip creator can list room invitations."
      );
    }

    const prisma = this.getPrisma();
    const now = new Date();
    const invites = await prisma.tripInvite.findMany({
      where: { roomId: params.roomId },
      orderBy: { createdAt: "asc" },
      select: {
        id: true,
        roomId: true,
        purpose: true,
        label: true,
        useLimit: true,
        useCount: true,
        createdAt: true,
        expiresAt: true,
        revokedAt: true,
        joiners: {
          orderBy: { joinedAt: "asc" },
          select: {
            id: true,
            displayName: true,
            role: true,
            status: true,
            isOnline: true,
            lastSeenAt: true,
          },
        },
      },
    });

    return ListInvitesResponseSchema.parse({
      roomId: params.roomId,
      invitations: invites.map((inv) => {
        let status: InviteStatus = "ACTIVE";
        if (inv.revokedAt !== null) {
          status = "REVOKED";
        } else if (inv.expiresAt.getTime() <= now.getTime()) {
          status = "EXPIRED";
        } else if (inv.useLimit !== null && inv.useCount >= inv.useLimit) {
          status = "CONSUMED";
        }

        return {
          id: inv.id,
          roomId: inv.roomId,
          purpose: inv.purpose,
          label: inv.label,
          status,
          useLimit: inv.useLimit,
          useCount: inv.useCount,
          createdAt: inv.createdAt.toISOString(),
          expiresAt: inv.expiresAt.toISOString(),
          revokedAt: inv.revokedAt ? inv.revokedAt.toISOString() : null,
          joinedParticipants: inv.joiners.map((p) => ({
            id: p.id,
            displayName: p.displayName,
            role: p.role,
            status: p.status,
            isOnline: p.isOnline,
            lastSeenAt: p.lastSeenAt.toISOString(),
          })),
        };
      }),
    });
  }

  /**
   * Individually revokes one invitation and disconnects ONLY the participant(s) who joined via
   * that specific invite_id (never disturbing other guardians or other active invites).
   */
  public async revokeInvitation(params: {
    roomId: string;
    actorParticipantId: string;
    actorRole: ParticipantRole;
    inviteId: string;
  }): Promise<z.infer<typeof RevokeInviteResponseSchema>> {
    if (params.actorRole !== "CREATOR") {
      throw new AppError(
        403,
        "FORBIDDEN",
        "Only the trip creator can revoke room invitations."
      );
    }

    const parsedInviteId = z.string().uuid().safeParse(params.inviteId);
    if (!parsedInviteId.success) {
      throw new AppError(400, "VALIDATION_ERROR", "Invalid invitation ID.");
    }
    const targetInviteId = parsedInviteId.data;

    const prisma = this.getPrisma();
    const now = new Date();
    const nowIso = now.toISOString();

    const txResult = await prisma.$transaction(
      async (tx) => {
        const lockedRooms = await tx.$queryRaw<
          Array<{
            id: string;
            mode: TripMode;
            status: TripRoomStatus;
            version: number;
            expires_at: Date;
          }>
        >`
          SELECT id, mode::text AS mode, status::text AS status, version, expires_at
          FROM trip_rooms
          WHERE id = ${params.roomId}::uuid
          FOR UPDATE
        `;

        const room = lockedRooms[0];
        if (!room) {
          throw new AppError(404, "TRIP_NOT_FOUND", "Trip room not found.");
        }
        if (isRoomEnded(room.status, room.expires_at, now)) {
          throw new AppError(410, "TRIP_ENDED", "This trip room has ended or expired.");
        }

        const lockedInvites = await tx.$queryRaw<
          Array<{
            id: string;
            purpose: InvitePurpose;
            revoked_at: Date | null;
          }>
        >`
          SELECT id, purpose::text AS purpose, revoked_at
          FROM trip_invites
          WHERE id = ${targetInviteId}::uuid
            AND room_id = ${params.roomId}::uuid
          FOR UPDATE
        `;

        const invite = lockedInvites[0];
        // Object-level isolation: missing or foreign-room inviteId returns 403 without leaking existence.
        if (!invite) {
          throw new AppError(403, "FORBIDDEN", "Invitation does not belong to this room.");
        }

        const effectiveRevokedAt = invite.revoked_at ?? now;
        if (invite.revoked_at === null) {
          await tx.tripInvite.update({
            where: { id: invite.id },
            data: { revokedAt: now },
          });
        }

        // Remove ONLY active non-creator participants who joined via this specific invite_id.
        const affected = await tx.$queryRaw<
          Array<{
            id: string;
            display_name: string;
            role: ParticipantRole;
            vehicle_type: VehicleType;
          }>
        >`
          SELECT id, display_name, role::text AS role, vehicle_type::text AS vehicle_type
          FROM trip_participants
          WHERE room_id = ${params.roomId}::uuid
            AND invite_id = ${invite.id}::uuid
            AND status = 'JOINED'
            AND role <> 'CREATOR'
          FOR UPDATE
        `;

        for (const member of affected) {
          await tx.tripParticipant.update({
            where: { id: member.id },
            data: {
              status: "REMOVED",
              isOnline: false,
              leftAt: now,
              lastSeenAt: now,
            },
          });

          await tx.$executeRaw`
            DELETE FROM live_locations
            WHERE participant_id = ${member.id}::uuid
              AND room_id = ${params.roomId}::uuid
          `;

          await tx.$executeRaw`
            DELETE FROM push_subscriptions
            WHERE participant_id = ${member.id}::uuid
              AND room_id = ${params.roomId}::uuid
          `;
        }

        const nextVersion = room.version + 1;
        await tx.tripRoom.update({
          where: { id: params.roomId },
          data: { version: nextVersion },
        });

        await tx.roomAuditEvent.create({
          data: {
            roomId: params.roomId,
            actorId: params.actorParticipantId,
            action: "INVITE_REVOKED",
            metadataRedacted: {
              purpose: invite.purpose,
              removedCount: affected.length,
            },
          },
        });

        return {
          inviteId: invite.id,
          revokedAt: effectiveRevokedAt.toISOString(),
          nextVersion,
          affected,
        };
      },
      { timeout: 15_000 }
    );

    const notifier = this.getPurgeNotifier();
    if (notifier) {
      for (const member of txResult.affected) {
        await notifier.notifyParticipantRemoved({
          roomId: params.roomId,
          participantId: member.id,
          displayName: member.display_name,
          role: member.role,
          vehicleType: member.vehicle_type,
          action: "REMOVED",
          roomStateVersion: txResult.nextVersion,
          serverTimestamp: nowIso,
        });
      }
    }

    return RevokeInviteResponseSchema.parse({
      inviteId: txResult.inviteId,
      revokedAt: txResult.revokedAt,
      removedParticipantIds: txResult.affected.map((m) => m.id),
    });
  }

  /**
   * Sets or clears the planned GeoJSON LineString corridor for a SAFE_TRIP room (CREATOR only).
   * Used by GuardianAnomalyService for PostGIS ST_Distance OFF_ROUTE evaluation.
   */
  public async setTripRoute(params: {
    roomId: string;
    actorParticipantId: string;
    actorRole: ParticipantRole;
    rawBody: unknown;
  }): Promise<z.infer<typeof SetTripRouteResponseSchema>> {
    if (params.actorRole !== "CREATOR") {
      throw new AppError(
        403,
        "FORBIDDEN",
        "Only the trip creator can set or clear the planned route."
      );
    }

    const body = SetTripRouteBodySchema.parse(params.rawBody);
    const prisma = this.getPrisma();
    const now = new Date();
    const nowIso = now.toISOString();
    const vertexCount = body.routeGeojson ? body.routeGeojson.coordinates.length : 0;

    await prisma.$transaction(
      async (tx) => {
        const lockedRooms = await tx.$queryRaw<
          Array<{
            id: string;
            mode: TripMode;
            status: TripRoomStatus;
            version: number;
            expires_at: Date;
          }>
        >`
          SELECT id, mode::text AS mode, status::text AS status, version, expires_at
          FROM trip_rooms
          WHERE id = ${params.roomId}::uuid
          FOR UPDATE
        `;

        const room = lockedRooms[0];
        if (!room) {
          throw new AppError(404, "TRIP_NOT_FOUND", "Trip room not found.");
        }
        if (isRoomEnded(room.status, room.expires_at, now)) {
          throw new AppError(410, "TRIP_ENDED", "This trip room has ended or expired.");
        }
        if (room.mode !== "SAFE_TRIP") {
          throw new AppError(
            403,
            "FORBIDDEN",
            "Planned route corridors are only supported in SAFE_TRIP rooms."
          );
        }

        await tx.tripRoom.update({
          where: { id: params.roomId },
          data: {
            routeGeojson: body.routeGeojson
              ? (body.routeGeojson as unknown as Prisma.InputJsonValue)
              : Prisma.DbNull,
            version: room.version + 1,
          },
        });

        await tx.roomAuditEvent.create({
          data: {
            roomId: params.roomId,
            actorId: params.actorParticipantId,
            action: body.routeGeojson ? "ROUTE_UPDATED" : "ROUTE_CLEARED",
            // Never log raw coordinates — record vertex count only.
            metadataRedacted: { vertexCount },
          },
        });
      },
      { timeout: 15_000 }
    );

    this.getPurgeNotifier()?.onTripRouteUpdated?.(params.roomId);

    return SetTripRouteResponseSchema.parse({
      roomId: params.roomId,
      vertexCount,
      updatedAt: nowIso,
    });
  }

  /**
   * Acknowledges or dismisses an advisory safety alert on a SAFE_TRIP room (GUARDIAN or CREATOR).
   */
  public async acknowledgeSafetyAlert(params: {
    roomId: string;
    actorParticipantId: string;
    actorRole: ParticipantRole;
    alertId: string;
    rawBody: unknown;
  }): Promise<z.infer<typeof AcknowledgeSafetyAlertResponseSchema>> {
    if (params.actorRole !== "GUARDIAN" && params.actorRole !== "CREATOR") {
      throw new AppError(
        403,
        "FORBIDDEN",
        "Only a guardian or the trip creator can acknowledge safety alerts."
      );
    }

    const parsedAlertId = z.string().uuid().safeParse(params.alertId);
    if (!parsedAlertId.success) {
      throw new AppError(400, "VALIDATION_ERROR", "Invalid safety alert ID.");
    }
    const targetAlertId = parsedAlertId.data;
    const body = AcknowledgeSafetyAlertBodySchema.parse(params.rawBody ?? {});

    const prisma = this.getPrisma();
    const now = new Date();
    const nowIso = now.toISOString();

    const txResult = await prisma.$transaction(
      async (tx) => {
        const lockedRooms = await tx.$queryRaw<
          Array<{
            id: string;
            mode: TripMode;
            status: TripRoomStatus;
            version: number;
            expires_at: Date;
          }>
        >`
          SELECT id, mode::text AS mode, status::text AS status, version, expires_at
          FROM trip_rooms
          WHERE id = ${params.roomId}::uuid
          FOR SHARE
        `;

        const room = lockedRooms[0];
        if (!room) {
          throw new AppError(404, "TRIP_NOT_FOUND", "Trip room not found.");
        }
        if (isRoomEnded(room.status, room.expires_at, now)) {
          throw new AppError(410, "TRIP_ENDED", "This trip room has ended or expired.");
        }

        const lockedAlerts = await tx.$queryRaw<
          Array<{
            id: string;
            room_id: string;
            participant_id: string;
            alert_type: string;
            status: string;
            created_at: Date;
            acknowledged_at: Date | null;
            resolved_at: Date | null;
          }>
        >`
          SELECT id, room_id, participant_id, alert_type::text AS alert_type, status::text AS status,
                 created_at, acknowledged_at, resolved_at
          FROM safety_alerts
          WHERE id = ${targetAlertId}::uuid
            AND room_id = ${params.roomId}::uuid
          FOR UPDATE
        `;

        const existing = lockedAlerts[0];
        // Object-level isolation: foreign or missing alertId returns 403 without leaking existence.
        if (!existing) {
          throw new AppError(403, "FORBIDDEN", "Safety alert does not belong to this room.");
        }

        const nextStatus = body.action === "DISMISS" ? "DISMISSED" : "ACKNOWLEDGED";
        const updated = await tx.safetyAlert.update({
          where: { id: existing.id },
          data: {
            status: nextStatus,
            acknowledgedAt: existing.acknowledged_at ?? now,
            resolvedAt: body.action === "DISMISS" ? now : existing.resolved_at,
          },
        });

        const nextVersion = room.version + 1;
        await tx.tripRoom.update({
          where: { id: params.roomId },
          data: { version: nextVersion },
        });

        await tx.roomAuditEvent.create({
          data: {
            roomId: params.roomId,
            actorId: params.actorParticipantId,
            action: body.action === "DISMISS" ? "ALERT_DISMISSED" : "ALERT_ACKNOWLEDGED",
            metadataRedacted: { alertType: existing.alert_type },
          },
        });

        const alertDto = SafetyAlertDtoSchema.parse({
          id: updated.id,
          roomId: updated.roomId,
          participantId: updated.participantId,
          alertType: updated.alertType,
          status: updated.status,
          advisoryMessage: formatGuardianAdvisoryMessage(updated.alertType),
          createdAt: updated.createdAt.toISOString(),
        });

        return { alertDto, nextVersion };
      },
      { timeout: 15_000 }
    );

    this.getPurgeNotifier()?.notifySafetyAlert?.({
      roomId: params.roomId,
      roomStateVersion: txResult.nextVersion,
      serverTimestamp: nowIso,
      alert: txResult.alertDto,
    });

    return AcknowledgeSafetyAlertResponseSchema.parse({
      alert: txResult.alertDto,
    });
  }
}
