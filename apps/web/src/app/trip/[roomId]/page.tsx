"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import type { Socket } from "socket.io-client";
import {
  ClientToServerEvents,
  GuidePinCreatedEventSchema,
  GuidePinExpiredEventSchema,
  LocationClearedEventSchema,
  ParticipantStatusEventSchema,
  RoadFlareCreatedEventSchema,
  RoadFlareResolvedEventSchema,
  ServerToClientEvents,
  ShortCodeSchema,
  TripErrorPayloadSchema,
  TripLocationEventSchema,
  TripStateEventSchema,
  TripTerminalEventSchema,
  classifyAccuracy,
  googleMapsDeepLink,
  haversineMeters,
  type GuideWaypointDto,
  type ParticipantDto,
  type RoadFlareDto,
  type TripSnapshot,
} from "@rastalive/contracts";
import { ActiveFlareBanner } from "@/components/ActiveFlareBanner";
import { EndTripModal } from "@/components/EndTripModal";
import { FlareBar } from "@/components/FlareBar";
import { GuidePinDrawer } from "@/components/GuidePinDrawer";
import { LiveTripMap } from "@/components/LiveTripMap";
import { ShareInviteModal } from "@/components/ShareInviteModal";
import {
  canRoleSendFlare,
  filterActiveFlares,
  primeAudioContext,
  triggerFlareAlertFeedback,
  type AudioContextLike,
} from "@/lib/flareHelpers";
import { canRoleManageGuidePins, filterActiveGuidePins } from "@/lib/guidePinHelpers";
import {
  ApiClientError,
  createOrRotateInvite,
  endTrip,
  getTripState,
  mapErrorToUiState,
  mapTerminalReasonToUiState,
  removeOrLeaveParticipant,
  type TerminalReason,
  type UiErrorState,
} from "@/lib/apiClient";
import {
  GeoTracker,
  detectInAppWebview,
  type GeoTrackerStatus,
  type LocationUpdatePayload,
} from "@/lib/geoTracker";
import {
  computeDualAges,
  formatDirectDistance,
  formatDualAgeBadge,
  type LatLngPoint,
} from "@/lib/mapHelpers";
import {
  canRoleShareLocation,
  cleanupRoomClientState,
  normalizeShortCodeInput,
  readCreatorInviteCache,
  readRoomSession,
  roomSessionStorageKey,
  updateCreatorInviteSession,
  updateRoomSessionMetadata,
  updateRoomSessionSequence,
  type RoomSessionRecord,
} from "@/lib/sessionStorage";
import { createTripSocket, isTerminalSocketError } from "@/lib/socketClient";

const DEFAULT_STYLE_URL = "https://tiles.openfreemap.org/styles/liberty";

type ConnectionBadge = "CONNECTING" | "LIVE" | "RECONNECTING" | "OFFLINE";

const INITIAL_GEO_STATUS: GeoTrackerStatus = {
  state: "IDLE",
  wakeLockActive: false,
  hasValidFix: false,
  accuracyTier: null,
  lastAccuracyM: null,
  needsPreciseLocation: false,
  errorMessage: null,
  lastSequence: 0,
};

export default function TripRoomPage() {
  const params = useParams<{ roomId: string }>();
  const router = useRouter();
  const roomId = typeof params.roomId === "string" ? params.roomId : "";

  const [session, setSession] = useState<RoomSessionRecord | null>(null);
  const [sessionChecked, setSessionChecked] = useState(false);
  const [creatorInviteUrl, setCreatorInviteUrl] = useState<string | null>(null);
  const [creatorShortCode, setCreatorShortCode] = useState<string | null>(null);
  const [shareModalOpen, setShareModalOpen] = useState(false);
  const [rotatingInvite, setRotatingInvite] = useState(false);
  const [rotateInviteError, setRotateInviteError] = useState<string | null>(null);
  const [guideInviteUrl, setGuideInviteUrl] = useState<string | null>(null);
  const [creatingGuideInvite, setCreatingGuideInvite] = useState(false);
  const [guideInviteError, setGuideInviteError] = useState<string | null>(null);
  const [endModalOpen, setEndModalOpen] = useState(false);
  const [endingTrip, setEndingTrip] = useState(false);
  const [endTripError, setEndTripError] = useState<string | null>(null);
  const [leavingTrip, setLeavingTrip] = useState(false);
  const [removingPid, setRemovingPid] = useState<string | null>(null);
  const [infoNotice, setInfoNotice] = useState<string | null>(null);

  const [snapshot, setSnapshot] = useState<TripSnapshot | null>(null);
  const [participantsById, setParticipantsById] = useState<Record<string, ParticipantDto>>({});
  const [flaresById, setFlaresById] = useState<Record<string, RoadFlareDto>>({});
  const [guidePinsById, setGuidePinsById] = useState<Record<string, GuideWaypointDto>>({});
  const [pinPlacementMode, setPinPlacementMode] = useState(false);
  const [draftPinCoords, setDraftPinCoords] = useState<LatLngPoint | null>(null);
  const [viewerCount, setViewerCount] = useState(0);
  const [selectedParticipantId, setSelectedParticipantId] = useState<string | null>(null);
  const [activeSocket, setActiveSocket] = useState<Socket | null>(null);
  const [copiedShortCode, setCopiedShortCode] = useState(false);
  const [permissionChecking, setPermissionChecking] = useState(false);

  const [connectionBadge, setConnectionBadge] = useState<ConnectionBadge>("CONNECTING");
  const [terminalError, setTerminalError] = useState<UiErrorState | null>(null);
  const [transientError, setTransientError] = useState<string | null>(null);

  const [serverOffsetMs, setServerOffsetMs] = useState(0);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [geoStatus, setGeoStatus] = useState<GeoTrackerStatus>(INITIAL_GEO_STATUS);
  const [inAppBrowser, setInAppBrowser] = useState<string | null>(null);
  const [copiedCurrentLink, setCopiedCurrentLink] = useState(false);

  // Fallback 6-char code box when landing on /trip/[roomId] without a saved session
  const [fallbackCode, setFallbackCode] = useState("");
  const [fallbackCodeError, setFallbackCodeError] = useState<string | null>(null);

  const serverOffsetRef = useRef(0);
  const hasConnectedOnceRef = useRef(false);
  const socketRef = useRef<Socket | null>(null);
  const trackerRef = useRef<GeoTracker | null>(null);
  const audioCtxRef = useRef<AudioContextLike | null>(null);

  const styleUrl = (process.env.NEXT_PUBLIC_MAP_STYLE_URL ?? DEFAULT_STYLE_URL).trim();

  // Restore saved session strictly from localStorage on mount (CLIENT_SPEC.md §2).
  useEffect(() => {
    setInAppBrowser(detectInAppWebview(navigator.userAgent));
    if (!roomId) {
      setSessionChecked(true);
      return;
    }

    const stored = readRoomSession(roomId);
    const cachedInvite = readCreatorInviteCache(roomId);
    setSession(stored);
    setCreatorInviteUrl(stored?.inviteUrl ?? cachedInvite?.inviteUrl ?? null);
    setCreatorShortCode(stored?.shortCode ?? cachedInvite?.shortCode ?? null);
    setSessionChecked(true);
  }, [roomId]);

  // 1-second UI tick driving both receivedAt connection age and capturedAt GPS age.
  useEffect(() => {
    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => clearInterval(timer);
  }, []);

  // Track browser online/offline state honestly.
  useEffect(() => {
    const onOffline = () => setConnectionBadge("OFFLINE");
    const onOnline = () => {
      if (socketRef.current?.connected) {
        setConnectionBadge("LIVE");
      } else {
        setConnectionBadge("RECONNECTING");
      }
    };
    window.addEventListener("offline", onOffline);
    window.addEventListener("online", onOnline);
    return () => {
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("online", onOnline);
    };
  }, []);

  // Multi-tab sync: keep invite rotations and leave/kill session clears aligned across tabs.
  useEffect(() => {
    if (!roomId) return;
    const expectedKey = roomSessionStorageKey(roomId);
    const onStorage = (event: StorageEvent) => {
      if (event.key !== expectedKey) return;
      if (event.newValue === null) {
        trackerRef.current?.stop({ emitStop: false });
        trackerRef.current = null;
        if (socketRef.current) {
          socketRef.current.removeAllListeners();
          socketRef.current.disconnect();
          socketRef.current = null;
        }
        setActiveSocket(null);
        setTerminalError({
          title: "Session closed in another tab",
          description:
            "This trip room was ended, left, or forgotten in another tab on this device.",
          clearSession: false,
          recoverable: false,
        });
        return;
      }
      const updated = readRoomSession(roomId);
      if (updated) {
        if (updated.inviteUrl) setCreatorInviteUrl(updated.inviteUrl);
        if (updated.shortCode !== undefined) setCreatorShortCode(updated.shortCode);
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [roomId]);

  // Auto-recover from PERMISSION_DENIED when the user switches Geolocation back to Allow (Safari-safe).
  useEffect(() => {
    if (geoStatus.state !== "PERMISSION_DENIED") return;
    let active = true;
    let permStatus: PermissionStatus | null = null;

    const attachPermissionWatcher = async () => {
      try {
        if (typeof navigator === "undefined" || !navigator.permissions?.query) return;
        const status = await navigator.permissions.query({
          name: "geolocation" as PermissionName,
        });
        if (!active) return;
        permStatus = status;
        const handleChange = () => {
          if (!active) return;
          if (status.state === "granted") {
            setGeoStatus((prev) =>
              prev.state === "PERMISSION_DENIED"
                ? { ...prev, state: "IDLE", errorMessage: null }
                : prev
            );
            trackerRef.current?.start();
          }
        };
        status.addEventListener("change", handleChange);
        if (status.state === "granted") {
          handleChange();
        }
      } catch {
        // iOS Safari / restricted webviews may reject permissions.query; manual retry remains available.
      }
    };

    void attachPermissionWatcher();
    return () => {
      active = false;
      if (permStatus) {
        permStatus.onchange = null;
      }
    };
  }, [geoStatus.state]);

  const applySnapshot = useCallback((nextSnap: TripSnapshot) => {
    const serverTimeMs = Date.parse(nextSnap.serverTime);
    if (Number.isFinite(serverTimeMs)) {
      const offset = serverTimeMs - Date.now();
      serverOffsetRef.current = offset;
      setServerOffsetMs(offset);
    }

    setSnapshot(nextSnap);
    setViewerCount(nextSnap.viewerCount);
    if (nextSnap.shortCode) {
      setCreatorShortCode(nextSnap.shortCode);
    }
    updateRoomSessionMetadata(nextSnap.roomId, {
      title: nextSnap.title,
      ...(nextSnap.shortCode ? { shortCode: nextSnap.shortCode } : {}),
      expiresAt: nextSnap.expiresAt,
    });

    const nextMap: Record<string, ParticipantDto> = {};
    for (const participant of nextSnap.participants) {
      nextMap[participant.id] = participant;
    }
    setParticipantsById(nextMap);

    const nextFlares: Record<string, RoadFlareDto> = {};
    for (const flare of nextSnap.activeFlares) {
      nextFlares[flare.id] = flare;
    }
    setFlaresById(nextFlares);

    const nextPins: Record<string, GuideWaypointDto> = {};
    for (const pin of nextSnap.activeGuidePins) {
      nextPins[pin.id] = pin;
    }
    setGuidePinsById(nextPins);
  }, []);

  const handleTerminalExit = useCallback(
    (codeOrReason: string, explicitReason?: TerminalReason) => {
      trackerRef.current?.stop({ emitStop: false });
      trackerRef.current = null;
      if (socketRef.current) {
        socketRef.current.removeAllListeners();
        socketRef.current.disconnect();
        socketRef.current = null;
      }
      setActiveSocket(null);
      setShareModalOpen(false);
      setEndModalOpen(false);

      const uiState = explicitReason
        ? mapTerminalReasonToUiState(explicitReason)
        : mapErrorToUiState(codeOrReason);

      if (uiState.clearSession && roomId) {
        cleanupRoomClientState(roomId);
      }
      setTerminalError(uiState);
    },
    [roomId]
  );

  const handleLocalEmit = useCallback(
    (payload: LocationUpdatePayload) => {
      if (!session) return;
      updateRoomSessionSequence(session.roomId, payload.sequence);

      const receivedAt = new Date(Date.now() + serverOffsetRef.current).toISOString();
      setParticipantsById((prev) => {
        const existing = prev[session.participantId];
        if (!existing) return prev;
        return {
          ...prev,
          [session.participantId]: {
            ...existing,
            isOnline: true,
            lastSeenAt: receivedAt,
            location: {
              participantId: session.participantId,
              lat: payload.lat,
              lng: payload.lng,
              accuracyM: payload.accuracyM,
              speedMps: payload.speedMps ?? null,
              headingDeg: payload.headingDeg ?? null,
              batteryPct: payload.batteryPct ?? null,
              sequence: payload.sequence,
              capturedAt: payload.capturedAt,
              receivedAt,
            },
          },
        };
      });
    },
    [session]
  );

  // Fetch initial state + connect authenticated Socket.IO once session is loaded.
  useEffect(() => {
    if (!session || !roomId) return;

    let cancelled = false;
    hasConnectedOnceRef.current = false;
    setConnectionBadge("CONNECTING");
    setTransientError(null);

    const socket = createTripSocket({
      roomId: session.roomId,
      token: session.sessionToken,
    });
    socketRef.current = socket;
    setActiveSocket(socket);

    const tracker = canRoleShareLocation(session.role)
      ? new GeoTracker({
          socket: {
            volatile: {
              emit: (event, payload) => {
                socket.volatile.emit(event, payload);
              },
            },
            emit: (event) => {
              socket.emit(event);
            },
          },
          getServerOffsetMs: () => serverOffsetRef.current,
          storageKey: `rl:seq:${session.roomId}`,
          initialMinSequence: session.lastSequence,
          onStatusChange: (nextStatus) => setGeoStatus(nextStatus),
          onLocalEmit: handleLocalEmit,
          onVisibilityResume: () => {
            if (!socket.connected) {
              socket.connect();
            } else {
              socket.emit(ClientToServerEvents.TRIP_RESYNC, {});
            }
          },
        })
      : null;
    trackerRef.current = tracker;

    // Fetch authoritative REST state immediately so map hydrates even before WS finishes.
    void getTripState(session.roomId, session.sessionToken)
      .then((initialSnap) => {
        if (cancelled) return;
        applySnapshot(initialSnap);
        const selfMember = initialSnap.participants.find((p) => p.id === session.participantId);
        if (selfMember?.location && tracker) {
          tracker.syncSequenceFloor(selfMember.location.sequence);
        }
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (err instanceof ApiClientError) {
          const ui = mapErrorToUiState(err.code);
          if (ui.clearSession) {
            handleTerminalExit(err.code);
          } else {
            setTransientError(`${ui.title}: ${ui.description}`);
          }
        }
      });

    // Visibility resume resync even for viewers or paused senders.
    const handleVisibility = () => {
      if (document.visibilityState === "visible" && socketRef.current) {
        if (!socketRef.current.connected) {
          socketRef.current.connect();
        } else {
          socketRef.current.emit(ClientToServerEvents.TRIP_RESYNC, {});
        }
      }
    };
    document.addEventListener("visibilitychange", handleVisibility);

    socket.on("connect", () => {
      setConnectionBadge("LIVE");
      setTransientError(null);
      if (hasConnectedOnceRef.current) {
        socket.emit(ClientToServerEvents.TRIP_RESYNC, {});
      }
      hasConnectedOnceRef.current = true;
    });

    socket.on("disconnect", () => {
      setConnectionBadge(navigator.onLine ? "RECONNECTING" : "OFFLINE");
    });

    socket.on("connect_error", (err) => {
      if (isTerminalSocketError(err.message)) {
        handleTerminalExit(err.message);
        return;
      }
      setConnectionBadge(navigator.onLine ? "RECONNECTING" : "OFFLINE");
      setTransientError("Connection interrupted. Reconnecting automatically...");
    });

    socket.on(ServerToClientEvents.TRIP_STATE, (raw: unknown) => {
      const parsed = TripStateEventSchema.safeParse(raw);
      if (!parsed.success) return;
      applySnapshot(parsed.data.snapshot);
      const selfMember = parsed.data.snapshot.participants.find(
        (p) => p.id === session.participantId
      );
      if (selfMember?.location && tracker) {
        tracker.syncSequenceFloor(selfMember.location.sequence);
      }
    });

    socket.on(ServerToClientEvents.TRIP_LOCATION, (raw: unknown) => {
      const parsed = TripLocationEventSchema.safeParse(raw);
      if (!parsed.success) return;

      const serverTsMs = Date.parse(parsed.data.serverTimestamp);
      if (Number.isFinite(serverTsMs)) {
        const offset = serverTsMs - Date.now();
        serverOffsetRef.current = offset;
        setServerOffsetMs(offset);
      }

      const loc = parsed.data.location;
      setParticipantsById((prev) => {
        const existing = prev[loc.participantId];
        if (!existing) {
          socket.emit(ClientToServerEvents.TRIP_RESYNC, {});
          return prev;
        }
        return {
          ...prev,
          [loc.participantId]: {
            ...existing,
            isOnline: true,
            lastSeenAt: loc.receivedAt,
            location: loc,
          },
        };
      });
    });

    socket.on(ServerToClientEvents.LOCATION_CLEARED, (raw: unknown) => {
      const parsed = LocationClearedEventSchema.safeParse(raw);
      if (!parsed.success) return;
      const { participantId } = parsed.data;
      setParticipantsById((prev) => {
        const existing = prev[participantId];
        if (!existing) return prev;
        return {
          ...prev,
          [participantId]: { ...existing, location: null },
        };
      });
    });

    socket.on(ServerToClientEvents.PARTICIPANT_STATUS, (raw: unknown) => {
      const parsed = ParticipantStatusEventSchema.safeParse(raw);
      if (!parsed.success) return;
      const ev = parsed.data;
      setViewerCount(ev.viewerCount);

      if (
        ev.participantId === session.participantId &&
        (ev.membership === "REMOVED" || ev.membership === "LEFT")
      ) {
        handleTerminalExit("PARTICIPANT_REMOVED");
        return;
      }

      setParticipantsById((prev) => {
        if (ev.membership === "LEFT" || ev.membership === "REMOVED") {
          const next = { ...prev };
          delete next[ev.participantId];
          return next;
        }
        const existing = prev[ev.participantId];
        return {
          ...prev,
          [ev.participantId]: {
            id: ev.participantId,
            displayName: ev.displayName,
            role: ev.role,
            vehicleType: ev.vehicleType,
            vehicleInfo: existing?.vehicleInfo ?? null,
            isOnline: ev.isOnline,
            lastSeenAt: ev.lastSeenAt,
            location: existing?.location ?? null,
          },
        };
      });
    });

    socket.on(ServerToClientEvents.ROADFLARE_CREATED, (raw: unknown) => {
      const parsed = RoadFlareCreatedEventSchema.safeParse(raw);
      if (!parsed.success) return;
      const { flare } = parsed.data;
      setFlaresById((prev) => ({ ...prev, [flare.id]: flare }));
      if (flare.participantId !== session.participantId) {
        triggerFlareAlertFeedback(flare.flareType, audioCtxRef);
      }
    });

    socket.on(ServerToClientEvents.ROADFLARE_RESOLVED, (raw: unknown) => {
      const parsed = RoadFlareResolvedEventSchema.safeParse(raw);
      if (!parsed.success) return;
      const { flareId } = parsed.data;
      setFlaresById((prev) => {
        if (!(flareId in prev)) return prev;
        const next = { ...prev };
        delete next[flareId];
        return next;
      });
    });

    socket.on(ServerToClientEvents.GUIDEPIN_CREATED, (raw: unknown) => {
      const parsed = GuidePinCreatedEventSchema.safeParse(raw);
      if (!parsed.success) return;
      const { pin } = parsed.data;
      setGuidePinsById((prev) => ({ ...prev, [pin.id]: pin }));
    });

    socket.on(ServerToClientEvents.GUIDEPIN_EXPIRED, (raw: unknown) => {
      const parsed = GuidePinExpiredEventSchema.safeParse(raw);
      if (!parsed.success) return;
      const { pinId } = parsed.data;
      setGuidePinsById((prev) => {
        if (!(pinId in prev)) return prev;
        const next = { ...prev };
        delete next[pinId];
        return next;
      });
    });

    socket.on(ServerToClientEvents.TRIP_ENDED, (raw: unknown) => {
      const parsed = TripTerminalEventSchema.safeParse(raw);
      if (parsed.success) {
        handleTerminalExit("TRIP_ENDED", parsed.data.reason);
      }
    });

    socket.on(ServerToClientEvents.TRIP_KILLED, (raw: unknown) => {
      const parsed = TripTerminalEventSchema.safeParse(raw);
      if (parsed.success) {
        handleTerminalExit("TRIP_ENDED", "KILLED");
      }
    });

    socket.on(ServerToClientEvents.ERROR, (raw: unknown) => {
      const parsed = TripErrorPayloadSchema.safeParse(raw);
      if (!parsed.success) return;
      if (isTerminalSocketError(parsed.data.code)) {
        handleTerminalExit(parsed.data.code);
        return;
      }
      setTransientError(`${parsed.data.code}: ${parsed.data.message}`);
    });

    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", handleVisibility);
      tracker?.stop();
      trackerRef.current = null;
      socket.removeAllListeners();
      socket.disconnect();
      socketRef.current = null;
      setActiveSocket(null);
    };
  }, [session, roomId, applySnapshot, handleLocalEmit, handleTerminalExit]);

  const handleStartSharing = useCallback(() => {
    primeAudioContext(audioCtxRef);
    setTransientError(null);
    trackerRef.current?.start();
  }, []);

  const handleResolveFlare = useCallback((flareId: string) => {
    socketRef.current?.emit(ClientToServerEvents.ROADFLARE_RESOLVE, { flareId });
  }, []);

  const handleExpireGuidePin = useCallback((pinId: string) => {
    socketRef.current?.emit(ClientToServerEvents.GUIDEPIN_EXPIRE, { pinId });
  }, []);

  const handleCreateGuideInvite = useCallback(async () => {
    if (!session || session.role !== "CREATOR" || creatingGuideInvite) return;
    setCreatingGuideInvite(true);
    setGuideInviteError(null);
    try {
      const res = await createOrRotateInvite(session.roomId, session.sessionToken, {
        purpose: "GUIDE_JOIN",
        rotate: true,
      });
      setGuideInviteUrl(res.inviteUrl);
      setInfoNotice("Co-pilot Guide invite link generated. Share it privately with your Guide.");
    } catch (err) {
      if (err instanceof ApiClientError) {
        const ui = mapErrorToUiState(err.code);
        if (ui.clearSession) {
          handleTerminalExit(err.code);
          return;
        }
        setGuideInviteError(ui.description);
      } else {
        setGuideInviteError("Could not generate Guide invite link. Check your connection.");
      }
    } finally {
      setCreatingGuideInvite(false);
    }
  }, [session, creatingGuideInvite, handleTerminalExit]);

  const handlePrimeAudio = useCallback(() => {
    primeAudioContext(audioCtxRef);
  }, []);

  const handleConfirmEndTrip = useCallback(
    async (action: "COMPLETE" | "KILL") => {
      if (!session) return;
      setEndTripError(null);
      setEndingTrip(true);
      try {
        const res = await endTrip(session.roomId, session.sessionToken, action);
        handleTerminalExit("TRIP_ENDED", res.status === "KILLED" ? "KILLED" : "COMPLETED");
      } catch (err) {
        if (err instanceof ApiClientError) {
          if (err.code === "TRIP_ENDED") {
            handleTerminalExit("TRIP_ENDED", action === "KILL" ? "KILLED" : "COMPLETED");
            return;
          }
          setEndTripError(mapErrorToUiState(err.code).description);
        } else {
          setEndTripError("Could not end trip room. Check your connection and retry.");
        }
      } finally {
        setEndingTrip(false);
      }
    },
    [session, handleTerminalExit]
  );

  const handleLeaveTrip = useCallback(async () => {
    if (!session || session.role === "CREATOR" || leavingTrip) return;
    const confirmed = window.confirm(
      "Leave this trip? Your live location will be erased immediately and you will need a new invite to rejoin."
    );
    if (!confirmed) return;

    setLeavingTrip(true);
    setTransientError(null);
    try {
      await removeOrLeaveParticipant(session.roomId, session.participantId, session.sessionToken);
      trackerRef.current?.stop({ emitStop: false });
      trackerRef.current = null;
      if (socketRef.current) {
        socketRef.current.removeAllListeners();
        socketRef.current.disconnect();
        socketRef.current = null;
      }
      setActiveSocket(null);
      cleanupRoomClientState(session.roomId);
      router.push("/");
    } catch (err) {
      if (err instanceof ApiClientError) {
        const ui = mapErrorToUiState(err.code);
        if (ui.clearSession) {
          handleTerminalExit(err.code);
          return;
        }
        setTransientError(`${ui.title}: ${ui.description}`);
      } else {
        setTransientError("Could not leave trip right now. Check your connection and retry.");
      }
    } finally {
      setLeavingTrip(false);
    }
  }, [session, leavingTrip, router, handleTerminalExit]);

  const handleRemoveParticipant = useCallback(
    async (target: ParticipantDto) => {
      if (!session || session.role !== "CREATOR" || removingPid) return;
      const confirmed = window.confirm(
        `Remove ${target.displayName} from this trip? Their live location will be erased and the room's invite link and join code will rotate automatically so they cannot rejoin with the old invite.`
      );
      if (!confirmed) return;

      setRemovingPid(target.id);
      setTransientError(null);
      try {
        const res = await removeOrLeaveParticipant(
          session.roomId,
          target.id,
          session.sessionToken
        );
        setParticipantsById((prev) => {
          const next = { ...prev };
          delete next[target.id];
          return next;
        });
        if (res.rotatedInvite) {
          const nextShortCode = res.rotatedInvite.shortCode ?? null;
          updateCreatorInviteSession(session.roomId, {
            inviteUrl: res.rotatedInvite.inviteUrl,
            shortCode: nextShortCode,
          });
          setCreatorInviteUrl(res.rotatedInvite.inviteUrl);
          setCreatorShortCode(nextShortCode);
          setSnapshot((prev) => (prev ? { ...prev, shortCode: nextShortCode } : prev));
          setInfoNotice(
            nextShortCode
              ? `${target.displayName} removed. Invite link rotated and new join code is ${nextShortCode}.`
              : `${target.displayName} removed and invite link rotated.`
          );
        } else {
          setInfoNotice(`${target.displayName} removed from this trip.`);
        }
      } catch (err) {
        if (err instanceof ApiClientError) {
          const ui = mapErrorToUiState(err.code);
          if (ui.clearSession) {
            handleTerminalExit(err.code);
            return;
          }
          setTransientError(`${ui.title}: ${ui.description}`);
        } else {
          setTransientError(`Could not remove ${target.displayName}. Please retry.`);
        }
      } finally {
        setRemovingPid(null);
      }
    },
    [session, removingPid, handleTerminalExit]
  );

  const handleRotateInvite = useCallback(async () => {
    if (!session || session.role !== "CREATOR" || rotatingInvite) return;
    setRotatingInvite(true);
    setRotateInviteError(null);
    try {
      const res = await createOrRotateInvite(session.roomId, session.sessionToken, {
        purpose: "GENERAL_JOIN",
        rotate: true,
      });
      const nextShortCode = res.shortCode ?? null;
      updateCreatorInviteSession(session.roomId, {
        inviteUrl: res.inviteUrl,
        shortCode: nextShortCode,
      });
      setCreatorInviteUrl(res.inviteUrl);
      setCreatorShortCode(nextShortCode);
      setSnapshot((prev) => (prev ? { ...prev, shortCode: nextShortCode } : prev));
      setInfoNotice(
        nextShortCode
          ? `Invite rotated. Old links/codes revoked; new join code is ${nextShortCode}.`
          : "Invite link rotated. Previous general invite links have been revoked."
      );
    } catch (err) {
      if (err instanceof ApiClientError) {
        const ui = mapErrorToUiState(err.code);
        if (ui.clearSession) {
          handleTerminalExit(err.code);
          return;
        }
        setRotateInviteError(ui.description);
      } else {
        setRotateInviteError("Could not rotate invite link. Check your connection and retry.");
      }
    } finally {
      setRotatingInvite(false);
    }
  }, [session, rotatingInvite, handleTerminalExit]);

  const handleStopSharing = useCallback(() => {
    trackerRef.current?.stop();
    if (!session) return;
    setParticipantsById((prev) => {
      const existing = prev[session.participantId];
      if (!existing) return prev;
      return {
        ...prev,
        [session.participantId]: { ...existing, location: null },
      };
    });
  }, [session]);

  const handleOpenGoogleMaps = useCallback(
    (lat: number, lng: number) => {
      const isSharing = geoStatus.state === "STARTING" || geoStatus.state === "SHARING";
      if (isSharing) {
        const confirmed = window.confirm(
          "Your location pauses while you are in another app (like Google Maps). Open directions anyway?"
        );
        if (!confirmed) return;
      }
      window.open(googleMapsDeepLink(lat, lng), "_blank", "noopener,noreferrer");
    },
    [geoStatus.state]
  );

  const handleCopyInviteForBrowser = useCallback(async () => {
    const targetUrl = creatorInviteUrl ?? window.location.href;
    try {
      await navigator.clipboard.writeText(targetUrl);
      setCopiedCurrentLink(true);
      setTimeout(() => setCopiedCurrentLink(false), 2500);
    } catch {
      setTransientError("Unable to copy link automatically.");
    }
  }, [creatorInviteUrl]);

  const handleCopyShortCode = useCallback(async (code: string) => {
    try {
      await navigator.clipboard.writeText(code);
      setCopiedShortCode(true);
      setTimeout(() => setCopiedShortCode(false), 2000);
    } catch {
      setTransientError("Unable to copy 6-character code automatically.");
    }
  }, []);

  const handleGoHome = useCallback(() => {
    const sharingNow = geoStatus.state === "STARTING" || geoStatus.state === "SHARING";
    if (sharingNow) {
      const confirmed = window.confirm(
        "Returning Home pauses foreground location sharing, while keeping you in this trip room so you can return anytime from Home. Go to Home?"
      );
      if (!confirmed) return;
    }
    router.push("/");
  }, [geoStatus.state, router]);

  const handleCheckPermissionAndRetry = useCallback(async () => {
    setPermissionChecking(true);
    try {
      if (typeof navigator !== "undefined" && navigator.permissions?.query) {
        const status = await navigator.permissions.query({
          name: "geolocation" as PermissionName,
        });
        if (status.state === "denied") {
          setTransientError(
            "Location is still blocked in browser site settings. Allow Location for DekhoRasta, then tap Retry or Reload."
          );
          return;
        }
      }
    } catch {
      // Safari / unsupported browsers proceed directly to watchPosition retry.
    } finally {
      setPermissionChecking(false);
    }
    setTransientError(null);
    primeAudioContext(audioCtxRef);
    trackerRef.current?.start();
  }, []);

  function handleFallbackCodeSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFallbackCodeError(null);
    const parsed = ShortCodeSchema.safeParse(normalizeShortCodeInput(fallbackCode));
    if (!parsed.success) {
      setFallbackCodeError("Enter a valid 6-character code (A–Z, 2–9; no 0, O, 1, I).");
      return;
    }
    window.location.assign(`/join#c=${encodeURIComponent(parsed.data)}`);
  }

  const participants = useMemo(() => {
    return Object.values(participantsById).sort((a, b) => {
      if (session && a.id === session.participantId) return -1;
      if (session && b.id === session.participantId) return 1;
      return a.displayName.localeCompare(b.displayName);
    });
  }, [participantsById, session]);

  // Default distance reference strictly to local user whenever they have a valid GPS fix.
  const activeReference = useMemo(() => {
    if (!session) return null;
    const selfEntry = participants.find(
      (p) => p.id === session.participantId && p.location !== null
    );
    return selfEntry ?? null;
  }, [participants, session]);

  const visibleActiveFlares = useMemo(() => {
    return filterActiveFlares(Object.values(flaresById), nowMs, serverOffsetMs);
  }, [flaresById, nowMs, serverOffsetMs]);

  const visibleActiveGuidePins = useMemo(() => {
    return filterActiveGuidePins(Object.values(guidePinsById), nowMs, serverOffsetMs);
  }, [guidePinsById, nowMs, serverOffsetMs]);

  const selfCoords = useMemo(() => {
    if (!session) return null;
    const selfLoc = participantsById[session.participantId]?.location;
    if (!selfLoc) return null;
    return { lat: selfLoc.lat, lng: selfLoc.lng };
  }, [participantsById, session]);

  if (!sessionChecked) {
    return (
      <main className="flex min-h-dvh items-center justify-center bg-slate-950 p-6 text-sm text-slate-300">
        Loading DekhoRasta trip room...
      </main>
    );
  }

  // CLIENT_SPEC.md §2: Direct link to /trip/[roomId] with no saved session -> never call state API.
  if (!session) {
    return (
      <main className="mx-auto flex min-h-dvh max-w-md flex-col justify-center px-4 py-8">
        <div className="rounded-2xl border border-slate-800 bg-slate-900 p-6 shadow-xl">
          <div className="text-xs font-semibold uppercase tracking-wider text-emerald-400">
            DekhoRasta
          </div>
          <h1 className="mt-1 text-xl font-bold text-slate-50">
            Ask the organiser for an invite link
          </h1>
          <p className="mt-2 text-sm text-slate-300">
            Trip room links are private to joined members. Ask the organiser to share the invite
            link or enter their 6-character join code below.
          </p>

          <form onSubmit={handleFallbackCodeSubmit} className="mt-5 space-y-3">
            <input
              type="text"
              maxLength={6}
              autoCapitalize="characters"
              value={fallbackCode}
              onChange={(e) => {
                setFallbackCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ""));
                setFallbackCodeError(null);
              }}
              placeholder="K7M4P9"
              aria-label="6-character join code"
              className="min-h-[50px] w-full rounded-xl border border-slate-700 bg-slate-950 px-4 text-center font-mono text-xl font-bold tracking-[0.25em] text-slate-50 placeholder:text-slate-600 focus:border-emerald-500 focus:outline-none"
            />
            {fallbackCodeError ? (
              <p className="text-xs text-red-300">{fallbackCodeError}</p>
            ) : null}
            <button
              type="submit"
              className="min-h-[48px] w-full rounded-xl bg-emerald-600 px-4 text-sm font-semibold text-white hover:bg-emerald-500"
            >
              Join with Code
            </button>
          </form>

          <div className="mt-4 text-center">
            <Link href="/" className="text-xs font-medium text-slate-400 hover:text-slate-200">
              ← Back to DekhoRasta Home
            </Link>
          </div>
        </div>
      </main>
    );
  }

  // Terminal recovery screen (TRIP_ENDED, PARTICIPANT_REMOVED, UNAUTHORIZED, FORBIDDEN).
  if (terminalError) {
    return (
      <main className="mx-auto flex min-h-dvh max-w-md flex-col justify-center px-4 py-8">
        <div className="rounded-2xl border border-red-900/60 bg-slate-900 p-6 text-center shadow-xl">
          <div className="text-xs font-semibold uppercase tracking-wider text-red-400">
            DekhoRasta
          </div>
          <h1 className="mt-2 text-xl font-bold text-slate-50">{terminalError.title}</h1>
          <p className="mt-2 text-sm text-slate-300">{terminalError.description}</p>
          <Link
            href="/"
            className="mt-5 inline-flex min-h-[48px] w-full items-center justify-center rounded-xl bg-emerald-600 px-5 text-sm font-semibold text-white hover:bg-emerald-500"
          >
            Return to DekhoRasta Home
          </Link>
        </div>
      </main>
    );
  }

  const isCreator = session.role === "CREATOR";
  const isGuideMeRoom = snapshot?.mode === "GUIDE_ME";
  const canShare = canRoleShareLocation(session.role);
  const canSendFlare = canRoleSendFlare(session.role) && session.role !== "GUIDE";
  const canManageGuidePins = canRoleManageGuidePins(snapshot?.mode, session.role);
  const isSharingActive = geoStatus.state === "STARTING" || geoStatus.state === "SHARING";
  const effectiveShortCode = creatorShortCode ?? snapshot?.shortCode ?? null;
  const effectiveExpiresAt = snapshot?.expiresAt ?? session.expiresAt;

  return (
    <div className="flex h-dvh w-full flex-col bg-slate-950 text-slate-100">
      {/* Top Compact Bar */}
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-slate-900/95 px-3 py-2 sm:px-4">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <button
            type="button"
            onClick={handleGoHome}
            title="Return to Home (keeps you in this trip room; pauses foreground GPS)"
            className="inline-flex min-h-[44px] shrink-0 items-center gap-1 rounded-xl border border-slate-700 bg-slate-950 px-3 text-xs font-medium text-slate-200 hover:bg-slate-800"
          >
            <span aria-hidden="true">←</span>
            <span>Home</span>
          </button>

          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className="truncate text-sm font-bold tracking-tight text-slate-50">
                {snapshot?.title ?? "DekhoRasta Convoy"}
              </span>
              <span
                className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                  connectionBadge === "LIVE"
                    ? "bg-emerald-950 text-emerald-300 ring-1 ring-emerald-500/40"
                    : connectionBadge === "OFFLINE"
                      ? "bg-red-950 text-red-300 ring-1 ring-red-500/40"
                      : "bg-amber-950 text-amber-300 ring-1 ring-amber-500/40"
                }`}
              >
                {connectionBadge}
              </span>
            </div>
            <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-slate-400">
              <span>{participants.length} in convoy</span>
              <span>·</span>
              <span title="Server-verified live viewers watching this trip">
                👁 {viewerCount} watching
              </span>
              {effectiveShortCode ? (
                <>
                  <span>·</span>
                  <button
                    type="button"
                    onClick={() => void handleCopyShortCode(effectiveShortCode)}
                    title="Tap to copy 6-character join code"
                    className="inline-flex min-h-[26px] items-center rounded-md border border-emerald-500/35 bg-emerald-950/60 px-2 font-mono text-[11px] font-semibold text-emerald-300 hover:bg-emerald-900/60"
                  >
                    {copiedShortCode ? "Code copied!" : `Code: ${effectiveShortCode}`}
                  </button>
                </>
              ) : null}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {isCreator ? (
            <>
              <button
                type="button"
                onClick={() => {
                  setRotateInviteError(null);
                  setShareModalOpen(true);
                }}
                className="min-h-[44px] rounded-xl bg-emerald-600 px-3.5 text-xs font-semibold text-white hover:bg-emerald-500"
              >
                Share / QR
              </button>
              <button
                type="button"
                onClick={() => {
                  setEndTripError(null);
                  setEndModalOpen(true);
                }}
                className="min-h-[44px] rounded-xl border border-red-500/70 bg-red-950/80 px-3.5 text-xs font-semibold text-red-100 hover:bg-red-900"
              >
                End / Kill
              </button>
            </>
          ) : (
            <button
              type="button"
              disabled={leavingTrip}
              onClick={() => void handleLeaveTrip()}
              className="min-h-[44px] rounded-xl border border-red-500/60 bg-red-950/70 px-3.5 text-xs font-semibold text-red-100 hover:bg-red-900 disabled:opacity-50"
            >
              {leavingTrip ? "Leaving..." : "Leave Trip"}
            </button>
          )}
        </div>
      </header>

      {/* Active Road Flare Banner (auto-clears on expiry tick) */}
      <ActiveFlareBanner
        flares={visibleActiveFlares}
        currentParticipantId={session.participantId}
        currentRole={session.role}
        nowMs={nowMs}
        serverOffsetMs={serverOffsetMs}
        onResolve={handleResolveFlare}
      />

      {/* Destination Banner with 1-tap Google Maps handoff (CLIENT_SPEC.md §4 pause confirmation) */}
      {snapshot?.destination ? (
        <div className="flex items-center justify-between gap-2 border-b border-amber-800/40 bg-amber-950/30 px-3 py-1.5 text-xs sm:px-4">
          <span className="truncate text-amber-100">
            <strong className="font-semibold text-amber-300">Destination:</strong>{" "}
            {snapshot.destination.label}
          </span>
          <button
            type="button"
            onClick={() =>
              handleOpenGoogleMaps(snapshot.destination!.lat, snapshot.destination!.lng)
            }
            className="shrink-0 rounded-md border border-amber-500/40 bg-amber-900/50 px-2.5 py-1 text-[11px] font-semibold text-amber-100 hover:bg-amber-800/60"
          >
            Open in Google Maps
          </button>
        </div>
      ) : null}

      {/* Honest foreground disclosure while sharing (ADR-001 / CLIENT_SPEC.md §4) */}
      {isSharingActive ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-emerald-900/60 bg-emerald-950/40 px-3 py-1.5 text-xs text-emerald-100 sm:px-4">
          <span>
            Keep this screen open to share your location (browser pauses when locked or switched).
          </span>
          <div className="flex items-center gap-1.5 text-[11px]">
            <span className="rounded bg-slate-900/80 px-2 py-0.5 text-emerald-300">
              {geoStatus.wakeLockActive ? "Screen awake" : "Wake Lock unavailable"}
            </span>
            {geoStatus.lastAccuracyM !== null ? (
              <span className="rounded bg-slate-900/80 px-2 py-0.5 text-slate-200">
                ±{Math.round(geoStatus.lastAccuracyM)}m
                {geoStatus.accuracyTier === "APPROXIMATE" ? " approx" : ""}
              </span>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* In-app browser warning */}
      {inAppBrowser ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-700/50 bg-amber-950/60 px-3 py-1.5 text-xs text-amber-100 sm:px-4">
          <span>
            Opened in <strong>{inAppBrowser}</strong>. Open in Chrome or Safari for reliable GPS.
          </span>
          <button
            type="button"
            onClick={() => void handleCopyInviteForBrowser()}
            className="rounded border border-amber-400/50 bg-amber-900/60 px-2.5 py-1 text-[11px] font-medium text-amber-100 hover:bg-amber-800/70"
          >
            {copiedCurrentLink ? "Copied!" : "Copy link"}
          </button>
        </div>
      ) : null}

      {/* Precise Location guidance */}
      {geoStatus.needsPreciseLocation ? (
        <div className="border-b border-amber-700/60 bg-amber-950/80 px-3 py-2 text-xs text-amber-100 sm:px-4">
          <div className="font-semibold">Turn on Precise Location</div>
          <p className="mt-0.5 text-amber-200/90">
            Fixes are coarser than 500m. <strong>Android Chrome:</strong> Site settings → Location
            → <em>Use precise location</em>. <strong>iOS Safari:</strong> Settings → Privacy &amp;
            Security → Location Services → Safari Websites → <em>Precise Location ON</em>.
          </p>
        </div>
      ) : null}

      {/* Permission Denied recovery steps */}
      {geoStatus.state === "PERMISSION_DENIED" ? (
        <div className="border-b border-red-800/70 bg-red-950/80 px-3 py-2.5 text-xs text-red-100 sm:px-4">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0 flex-1">
              <div className="font-semibold">Location Permission Denied</div>
              <p className="mt-0.5 text-red-200/90">
                <strong>Android Chrome:</strong> Tap the tune/lock icon in the address bar →
                Permissions → Location → Allow, then tap <em>Check &amp; Retry</em>.{" "}
                <strong>iOS Safari:</strong> Settings → Privacy &amp; Security → Location Services
                → Safari Websites → While Using the App, then reload.
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <button
                type="button"
                disabled={permissionChecking}
                onClick={() => void handleCheckPermissionAndRetry()}
                className="min-h-[36px] rounded-lg bg-red-600 px-3 text-[11px] font-semibold text-white hover:bg-red-500 disabled:opacity-50"
              >
                {permissionChecking ? "Checking..." : "Check & Retry"}
              </button>
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="min-h-[36px] rounded-lg border border-red-400/50 bg-red-950 px-2.5 text-[11px] font-medium text-red-100 hover:bg-red-900"
              >
                Reload
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {geoStatus.errorMessage && geoStatus.state !== "PERMISSION_DENIED" ? (
        <div className="border-b border-amber-900/60 bg-amber-950/60 px-3 py-1.5 text-xs text-amber-200 sm:px-4">
          {geoStatus.errorMessage}
        </div>
      ) : null}

      {infoNotice ? (
        <div className="flex items-center justify-between gap-2 border-b border-emerald-800/60 bg-emerald-950/70 px-3 py-1.5 text-xs text-emerald-100 sm:px-4">
          <span>{infoNotice}</span>
          <button
            type="button"
            onClick={() => setInfoNotice(null)}
            className="shrink-0 rounded border border-emerald-500/40 px-2 py-0.5 text-[11px] font-medium text-emerald-200 hover:bg-emerald-900/60"
          >
            Dismiss
          </button>
        </div>
      ) : null}

      {transientError ? (
        <div className="border-b border-amber-900/60 bg-amber-950/70 px-3 py-1.5 text-xs text-amber-200 sm:px-4">
          {transientError}
        </div>
      ) : null}

      {/* Full-Bleed Map Viewport */}
      <div className="relative min-h-0 flex-1">
        <LiveTripMap
          participants={participants}
          nowMs={nowMs}
          serverOffsetMs={serverOffsetMs}
          styleUrl={styleUrl}
          currentParticipantId={session.participantId}
          referenceParticipantId={activeReference?.id ?? null}
          selectedParticipantId={selectedParticipantId}
          onSelectParticipant={setSelectedParticipantId}
          destination={snapshot?.destination ?? null}
          activeFlares={visibleActiveFlares}
          activeGuidePins={visibleActiveGuidePins}
          pinPlacementMode={canManageGuidePins && pinPlacementMode}
          draftPinCoords={draftPinCoords}
          onMapTapForPin={(coords) => setDraftPinCoords(coords)}
        />
      </div>

      {/* Bottom Convoy Tray (Guide Pins + Flares + Share/Stop toggle + Participant Strip) */}
      <section
        aria-label="Convoy controls and participants"
        className="border-t border-slate-800 bg-slate-900/95 px-3 py-2.5 sm:px-4"
      >
        {/* GUIDE_ME Temporary Directional Pins Drawer */}
        {isGuideMeRoom ? (
          <GuidePinDrawer
            socket={activeSocket}
            activePins={visibleActiveGuidePins}
            canManagePins={canManageGuidePins}
            pinPlacementMode={pinPlacementMode}
            draftCoords={draftPinCoords}
            nowMs={nowMs}
            serverOffsetMs={serverOffsetMs}
            onTogglePlacementMode={setPinPlacementMode}
            onClearDraftCoords={() => setDraftPinCoords(null)}
            onExpirePin={handleExpireGuidePin}
            onOpenGoogleMaps={handleOpenGoogleMaps}
          />
        ) : null}

        {/* Durable Road Flare Bar (hidden for VIEWER & non-sharing GUIDE roles) */}
        {canSendFlare ? (
          <div className="mb-2.5 border-b border-slate-800/80 pb-2">
            <FlareBar
              socket={activeSocket}
              coords={selfCoords}
              onUserGesture={handlePrimeAudio}
              onRequestShareLocation={
                canShare && !isSharingActive && connectionBadge !== "OFFLINE"
                  ? handleStartSharing
                  : undefined
              }
            />
          </div>
        ) : null}

        <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
          {canShare ? (
            isSharingActive ? (
              <button
                type="button"
                onClick={handleStopSharing}
                className="min-h-[52px] flex-1 rounded-xl border border-red-500/60 bg-red-950/80 px-4 text-sm font-semibold text-red-100 transition hover:bg-red-900/80 sm:max-w-xs"
              >
                {geoStatus.state === "STARTING" ? "Acquiring GPS... · Stop" : "Stop Sharing Location"}
              </button>
            ) : (
              <button
                type="button"
                disabled={connectionBadge === "OFFLINE"}
                onClick={handleStartSharing}
                className="min-h-[52px] flex-1 rounded-xl bg-emerald-600 px-4 text-sm font-semibold text-white shadow transition hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-50 sm:max-w-xs"
              >
                Share My Location
              </button>
            )
          ) : (
            <div className="inline-flex min-h-[44px] items-center rounded-xl border border-slate-700 bg-slate-950 px-3.5 text-xs font-medium text-slate-300">
              {session.role === "GUIDE"
                ? "Co-pilot Guide mode · Drop turn pins on the map (GPS sharing off)"
                : "View-only mode · GPS sharing disabled for viewers"}
            </div>
          )}

          <div className="text-[11px] text-slate-400">
            Tap any car on map or list to measure{" "}
            <strong className="text-slate-200">Direct distance</strong>
          </div>
        </div>

        <div className="flex gap-2 overflow-x-auto pb-1">
          {participants.map((p) => {
            const loc = p.location;
            const ages = loc ? computeDualAges(loc, nowMs, serverOffsetMs) : null;
            const dualBadge = ages ? formatDualAgeBadge(ages) : null;
            const accTier = loc ? classifyAccuracy(loc.accuracyM, false) : null;
            const isSelf = p.id === session.participantId;
            const isReference = activeReference?.id === p.id;
            const isSelected = selectedParticipantId === p.id;
            const directDistanceLabel =
              loc && activeReference?.location && !isReference
                ? formatDirectDistance(
                    haversineMeters(
                      activeReference.location.lat,
                      activeReference.location.lng,
                      loc.lat,
                      loc.lng
                    )
                  )
                : isReference && loc
                  ? "Reference"
                  : !activeReference && loc && !isSelf
                    ? "Share GPS"
                    : "—";

            return (
              <div
                key={p.id}
                className={`flex min-w-[225px] shrink-0 flex-col gap-1.5 rounded-xl border px-3 py-2 text-left text-xs transition ${
                  isSelected
                    ? "border-sky-500/80 bg-slate-950 ring-1 ring-sky-500/40"
                    : isReference
                      ? "border-emerald-500/60 bg-slate-950"
                      : "border-slate-800 bg-slate-950/70 hover:border-slate-700"
                }`}
              >
                <button
                  type="button"
                  onClick={() => setSelectedParticipantId((prev) => (prev === p.id ? null : p.id))}
                  className="flex flex-col gap-1 text-left"
                >
                  <div className="flex w-full items-center justify-between gap-2">
                    <span className="truncate font-semibold text-slate-100">
                      {p.displayName}
                      {isSelf ? " (You)" : ""}
                    </span>
                    <span className="shrink-0 font-mono text-[11px] text-slate-300">
                      {directDistanceLabel}
                    </span>
                  </div>

                  <div className="flex items-center gap-1.5 text-[10px] text-slate-400">
                    <span>{p.role}</span>
                    <span>·</span>
                    <span>{p.vehicleType}</span>
                    {p.vehicleInfo ? (
                      <>
                        <span>·</span>
                        <span className="truncate">{p.vehicleInfo}</span>
                      </>
                    ) : null}
                  </div>

                  {loc && dualBadge ? (
                    <div className="flex flex-wrap items-center gap-1 text-[11px]">
                      <span
                        className={`rounded px-1.5 py-0.5 font-medium ${
                          dualBadge.tone === "live"
                            ? "bg-emerald-950 text-emerald-300"
                            : dualBadge.tone === "warn"
                              ? "bg-amber-950 text-amber-200"
                              : "bg-red-950 text-red-200"
                        }`}
                      >
                        {dualBadge.primaryLabel}
                      </span>

                      {dualBadge.secondaryLabel ? (
                        <span className="text-slate-400">{dualBadge.secondaryLabel}</span>
                      ) : null}

                      <span
                        className="text-[10px] text-slate-400"
                        title={`Last seen: ${p.lastSeenAt}`}
                      >
                        · {new Date(p.lastSeenAt).toLocaleTimeString([], {
                          hour: "2-digit",
                          minute: "2-digit",
                          second: "2-digit",
                        })}
                      </span>

                      {accTier === "APPROXIMATE" || accTier === "DEGRADED" ? (
                        <span className="rounded bg-slate-800 px-1.5 py-0.5 text-amber-200">
                          {accTier.toLowerCase()} (±{Math.round(loc.accuracyM)}m)
                        </span>
                      ) : null}
                    </div>
                  ) : (
                    <div className="text-[11px] text-slate-500" title={`Last seen: ${p.lastSeenAt}`}>
                      {p.role === "VIEWER"
                        ? p.isOnline
                          ? "Watching live"
                          : "Viewer offline"
                        : p.isOnline
                          ? "No GPS fix yet"
                          : `Offline · Last seen ${new Date(p.lastSeenAt).toLocaleTimeString([], {
                              hour: "2-digit",
                              minute: "2-digit",
                              second: "2-digit",
                            })}`}
                    </div>
                  )}
                </button>

                {isCreator && !isSelf ? (
                  <div className="flex justify-end border-t border-slate-800/80 pt-1.5">
                    <button
                      type="button"
                      disabled={removingPid === p.id}
                      onClick={() => void handleRemoveParticipant(p)}
                      className="rounded-md border border-red-500/50 bg-red-950/60 px-2.5 py-1 text-[11px] font-semibold text-red-200 hover:bg-red-900/70 disabled:opacity-50"
                    >
                      {removingPid === p.id ? "Removing..." : "Remove"}
                    </button>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      </section>

      <ShareInviteModal
        open={shareModalOpen}
        onClose={() => setShareModalOpen(false)}
        title={snapshot?.title ?? "DekhoRasta Convoy"}
        mode={snapshot?.mode ?? "CONVOY"}
        inviteUrl={creatorInviteUrl}
        shortCode={effectiveShortCode}
        expiresAt={effectiveExpiresAt}
        onRotateInvite={handleRotateInvite}
        rotating={rotatingInvite}
        rotateError={rotateInviteError}
        guideInviteUrl={guideInviteUrl}
        onCreateGuideInvite={isGuideMeRoom ? handleCreateGuideInvite : undefined}
        creatingGuideInvite={creatingGuideInvite}
        guideInviteError={guideInviteError}
      />

      <EndTripModal
        open={endModalOpen}
        onClose={() => setEndModalOpen(false)}
        title={snapshot?.title ?? "DekhoRasta Convoy"}
        submitting={endingTrip}
        error={endTripError}
        onConfirmAction={handleConfirmEndTrip}
      />
    </div>
  );
}
