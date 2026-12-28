import { Router } from "express";
import type { AppConfig } from "../../config";
import type { PrismaClient } from "../../generated/prisma/client";
import {
  createAuthSessionMiddleware,
  getParticipantSession,
} from "../../middleware/authSession";
import type { PurgeRoomNotifier } from "./purgeRoom";
import { TripRoomService } from "./tripRoomService";

export interface TripRoomRouterDeps {
  getPrisma: () => PrismaClient;
  config: AppConfig;
  getPurgeNotifier?: () => PurgeRoomNotifier | null;
}

export function createTripRoomRouter(deps: TripRoomRouterDeps): Router {
  const router = Router();
  const service = new TripRoomService(deps);
  const requireParticipantSession = createAuthSessionMiddleware({
    jwtSecret: deps.config.env.sessionJwtSecret,
    getPrisma: deps.getPrisma,
  });

  router.post("/trips", async (req, res) => {
    const created = await service.createTrip(req.body);
    res.status(201).json(created);
  });

  router.post("/trips/preview", async (req, res) => {
    const preview = await service.previewTrip(req.body);
    res.status(200).json(preview);
  });

  router.post("/trips/join", async (req, res) => {
    const joined = await service.joinTrip(req.body);
    res.status(200).json(joined);
  });

  router.get("/trips/:id/state", requireParticipantSession, async (_req, res) => {
    const session = getParticipantSession(res);
    const snapshot = await service.getTripState(session.roomId, session.role);
    res.status(200).json(snapshot);
  });

  router.post("/trips/:id/end", requireParticipantSession, async (req, res) => {
    const session = getParticipantSession(res);
    const ended = await service.endTrip({
      roomId: session.roomId,
      participantId: session.participantId,
      role: session.role,
      rawBody: req.body,
    });
    res.status(200).json(ended);
  });

  return router;
}
