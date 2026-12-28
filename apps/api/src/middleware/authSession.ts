import type { RequestHandler, Response } from "express";
import { z } from "zod";
import type { ParticipantRole } from "@rastalive/contracts";
import type { PrismaClient } from "../generated/prisma/client";
import { verifyParticipantJwt } from "../modules/participant/sessionJwt";
import { AppError } from "./errorHandler";

const UuidParamSchema = z.string().uuid();
const TERMINAL_ROOM_STATUSES = new Set(["COMPLETED", "EXPIRED", "KILLED"]);

export interface ParticipantSessionContext {
  participantId: string;
  roomId: string;
  role: ParticipantRole;
}

export interface AuthSessionMiddlewareOptions {
  jwtSecret: string;
  getPrisma: () => PrismaClient;
}

export function getParticipantSession(res: Response): ParticipantSessionContext {
  const session = res.locals["participantSession"] as ParticipantSessionContext | undefined;
  if (!session) {
    throw new AppError(401, "UNAUTHORIZED", "Authentication required.");
  }
  return session;
}

export function createAuthSessionMiddleware(
  options: AuthSessionMiddlewareOptions
): RequestHandler {
  return async (req, res, next) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      next(new AppError(401, "UNAUTHORIZED", "Missing or invalid Bearer token."));
      return;
    }

    const token = authHeader.slice("Bearer ".length).trim();
    if (!token) {
      next(new AppError(401, "UNAUTHORIZED", "Missing Bearer token."));
      return;
    }

    let claims;
    try {
      claims = await verifyParticipantJwt(token, options.jwtSecret);
    } catch {
      next(new AppError(401, "UNAUTHORIZED", "Invalid or expired session token."));
      return;
    }

    const parsedRoomId = UuidParamSchema.safeParse(req.params["id"]);
    if (!parsedRoomId.success) {
      next(new AppError(400, "VALIDATION_ERROR", "Invalid trip room ID."));
      return;
    }

    // Strict cross-room check BEFORE any DB query on :id so callers cannot probe room existence.
    if (claims.roomId !== parsedRoomId.data) {
      next(new AppError(403, "FORBIDDEN", "Access denied for this trip room."));
      return;
    }

    const prisma = options.getPrisma();
    const participant = await prisma.tripParticipant.findFirst({
      where: {
        id: claims.participantId,
        roomId: claims.roomId,
      },
      select: {
        id: true,
        roomId: true,
        role: true,
        status: true,
        room: {
          select: {
            id: true,
            status: true,
            expiresAt: true,
          },
        },
      },
    });

    if (!participant) {
      next(new AppError(401, "UNAUTHORIZED", "Session participant not found."));
      return;
    }

    if (participant.status !== "JOINED") {
      next(
        new AppError(403, "PARTICIPANT_REMOVED", "Participant is no longer active in this room.")
      );
      return;
    }

    const now = new Date();
    if (
      TERMINAL_ROOM_STATUSES.has(participant.room.status) ||
      participant.room.expiresAt.getTime() <= now.getTime()
    ) {
      next(new AppError(410, "TRIP_ENDED", "This trip room has ended or expired."));
      return;
    }

    // Authoritative session derived strictly from verified JWT + live DB membership.
    res.locals["participantSession"] = {
      participantId: participant.id,
      roomId: participant.roomId,
      role: participant.role,
    } satisfies ParticipantSessionContext;

    next();
  };
}
