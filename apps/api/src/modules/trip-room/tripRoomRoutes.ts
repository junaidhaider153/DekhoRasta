import {
  HttpLocationStopResponseSchema,
  HttpLocationUpdateResponseSchema,
  type ErrorCodeSchema,
} from "@rastalive/contracts";
import { Router } from "express";
import type { z } from "zod";
import type { AppConfig } from "../../config";
import type { PrismaClient } from "../../generated/prisma/client";
import {
  createAuthSessionMiddleware,
  getParticipantSession,
} from "../../middleware/authSession";
import { AppError } from "../../middleware/errorHandler";
import {
  createTripRateLimiters,
  type RateLimitOverrideOptions,
} from "../../middleware/rateLimiters";
import {
  PushNotificationService,
  type PushDeliveryAdapter,
} from "../guardian/pushDeliveryService";
import { LocationService } from "../location/locationService";
import type { PurgeRoomNotifier } from "./purgeRoom";
import { TripRoomService } from "./tripRoomService";

type ErrorCode = z.infer<typeof ErrorCodeSchema>;

function mapLocationErrorToStatus(code: ErrorCode): number {
  switch (code) {
    case "VALIDATION_ERROR":
      return 400;
    case "UNAUTHORIZED":
      return 401;
    case "FORBIDDEN":
    case "PARTICIPANT_REMOVED":
      return 403;
    case "TRIP_NOT_FOUND":
      return 404;
    case "TRIP_ENDED":
      return 410;
    case "RATE_LIMITED":
      return 429;
    default:
      return 500;
  }
}

export interface TripRoomRouterDeps {
  getPrisma: () => PrismaClient;
  config: AppConfig;
  getPurgeNotifier?: () => PurgeRoomNotifier | null;
  pushAdapter?: PushDeliveryAdapter;
  rateLimits?: RateLimitOverrideOptions;
}

export function createTripRoomRouter(deps: TripRoomRouterDeps): Router {
  const router = Router();
  const service = new TripRoomService(deps);
  const fallbackLocationService = new LocationService({
    getPrisma: deps.getPrisma,
    config: deps.config,
  });
  const pushService = new PushNotificationService({
    getPrisma: deps.getPrisma,
    config: deps.config,
    adapter: deps.pushAdapter,
  });
  const limiters = createTripRateLimiters(deps.config.tripPolicy.rate_limits, deps.rateLimits);
  const requireParticipantSession = createAuthSessionMiddleware({
    jwtSecret: deps.config.env.sessionJwtSecret,
    getPrisma: deps.getPrisma,
  });

  router.post("/trips", limiters.createTrip, limiters.createTripHourly, async (req, res) => {
    const created = await service.createTrip(req.body);
    res.status(201).json(created);
  });

  router.post(
    "/trips/preview",
    limiters.previewOrJoin,
    ...limiters.shortCodeGuard,
    async (req, res) => {
      const preview = await service.previewTrip(req.body);
      res.status(200).json(preview);
    }
  );

  router.post(
    "/trips/join",
    limiters.previewOrJoin,
    ...limiters.shortCodeGuard,
    async (req, res) => {
      const joined = await service.joinTrip(req.body);
      res.status(200).json(joined);
    }
  );

  router.get(
    "/trips/:id/state",
    limiters.roomAction,
    requireParticipantSession,
    async (_req, res) => {
      const session = getParticipantSession(res);
      const snapshot = await service.getTripState(session.roomId, session.role);
      res.status(200).json(snapshot);
    }
  );

  router.post(
    "/trips/:id/end",
    limiters.roomAction,
    requireParticipantSession,
    async (req, res) => {
      const session = getParticipantSession(res);
      const ended = await service.endTrip({
        roomId: session.roomId,
        participantId: session.participantId,
        role: session.role,
        rawBody: req.body,
      });
      res.status(200).json(ended);
    }
  );

  router.delete(
    "/trips/:id/participants/:pid",
    limiters.roomAction,
    requireParticipantSession,
    async (req, res) => {
      const session = getParticipantSession(res);
      const rawPid = req.params["pid"];
      const targetParticipantId = typeof rawPid === "string" ? rawPid : "";
      const result = await service.removeOrLeaveParticipant({
        roomId: session.roomId,
        actorParticipantId: session.participantId,
        actorRole: session.role,
        targetParticipantId,
      });
      res.status(200).json(result);
    }
  );

  router.get(
    "/trips/:id/invitations",
    limiters.roomAction,
    requireParticipantSession,
    async (_req, res) => {
      const session = getParticipantSession(res);
      const list = await service.listInvitations({
        roomId: session.roomId,
        actorRole: session.role,
      });
      res.status(200).json(list);
    }
  );

  router.post(
    "/trips/:id/invitations",
    limiters.roomAction,
    requireParticipantSession,
    async (req, res) => {
      const session = getParticipantSession(res);
      const invite = await service.createOrRotateInvite({
        roomId: session.roomId,
        actorParticipantId: session.participantId,
        actorRole: session.role,
        rawBody: req.body,
      });
      res.status(201).json(invite);
    }
  );

  router.delete(
    "/trips/:id/invitations/:inviteId",
    limiters.roomAction,
    requireParticipantSession,
    async (req, res) => {
      const session = getParticipantSession(res);
      const rawInviteId = req.params["inviteId"];
      const inviteId = typeof rawInviteId === "string" ? rawInviteId : "";
      const revoked = await service.revokeInvitation({
        roomId: session.roomId,
        actorParticipantId: session.participantId,
        actorRole: session.role,
        inviteId,
      });
      res.status(200).json(revoked);
    }
  );

  router.put(
    "/trips/:id/route",
    limiters.roomAction,
    requireParticipantSession,
    async (req, res) => {
      const session = getParticipantSession(res);
      const updated = await service.setTripRoute({
        roomId: session.roomId,
        actorParticipantId: session.participantId,
        actorRole: session.role,
        rawBody: req.body,
      });
      res.status(200).json(updated);
    }
  );

  router.post(
    "/trips/:id/alerts/:alertId/ack",
    limiters.roomAction,
    requireParticipantSession,
    async (req, res) => {
      const session = getParticipantSession(res);
      const rawAlertId = req.params["alertId"];
      const alertId = typeof rawAlertId === "string" ? rawAlertId : "";
      const acked = await service.acknowledgeSafetyAlert({
        roomId: session.roomId,
        actorParticipantId: session.participantId,
        actorRole: session.role,
        alertId,
        rawBody: req.body,
      });
      res.status(200).json(acked);
    }
  );

  router.post(
    "/trips/:id/push-subscriptions",
    limiters.roomAction,
    requireParticipantSession,
    async (req, res) => {
      const session = getParticipantSession(res);
      const saved = await pushService.registerSubscription({
        roomId: session.roomId,
        participantId: session.participantId,
        rawBody: req.body,
      });
      res.status(201).json(saved);
    }
  );

  router.delete(
    "/trips/:id/push-subscriptions",
    limiters.roomAction,
    requireParticipantSession,
    async (req, res) => {
      const session = getParticipantSession(res);
      const removed = await pushService.deleteSubscriptions({
        roomId: session.roomId,
        participantId: session.participantId,
        rawBody: req.body,
      });
      res.status(200).json(removed);
    }
  );

  router.post(
    "/trips/:id/location",
    limiters.roomAction,
    requireParticipantSession,
    async (req, res) => {
      const session = getParticipantSession(res);
      const actor = {
        participantId: session.participantId,
        roomId: session.roomId,
        role: session.role,
      };
      const notifier = deps.getPurgeNotifier?.() ?? null;
      const result = notifier?.ingestLocationUpdate
        ? await notifier.ingestLocationUpdate(actor, req.body)
        : await fallbackLocationService.handleLocationUpdate(actor, req.body);

      if (!result.ok) {
        throw new AppError(mapLocationErrorToStatus(result.code), result.code, result.message);
      }

      const body = HttpLocationUpdateResponseSchema.parse({
        location: result.location,
        roomStateVersion: result.roomStateVersion,
        serverTimestamp: result.serverTimestamp,
      });
      res.status(200).json(body);
    }
  );

  router.delete(
    "/trips/:id/location",
    limiters.roomAction,
    requireParticipantSession,
    async (_req, res) => {
      const session = getParticipantSession(res);
      const actor = {
        participantId: session.participantId,
        roomId: session.roomId,
        role: session.role,
      };
      const notifier = deps.getPurgeNotifier?.() ?? null;
      const result = notifier?.ingestLocationStop
        ? await notifier.ingestLocationStop(actor)
        : await fallbackLocationService.handleLocationStop(actor);

      if (!result.ok) {
        throw new AppError(mapLocationErrorToStatus(result.code), result.code, result.message);
      }

      const body = HttpLocationStopResponseSchema.parse({
        cleared: true,
        participantId: result.participantId,
        roomId: result.roomId,
        roomStateVersion: result.roomStateVersion,
        serverTimestamp: result.serverTimestamp,
      });
      res.status(200).json(body);
    }
  );

  return router;
}
