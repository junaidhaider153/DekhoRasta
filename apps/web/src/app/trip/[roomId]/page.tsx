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
  SafetyAlertEventSchema,
  ServerToClientEvents,
  ShortCodeSchema,
  TripErrorPayloadSchema,
  TripLocationEventSchema,
  TripStateEventSchema,
  TripTerminalEventSchema,
  haversineMeters,
  type GuideWaypointDto,
  type ParticipantDto,
  type RoadFlareDto,
  type SafetyAlertDto,
  type TripInviteSummaryDto,
  type TripSnapshot,
} from "@rastalive/contracts";
import { ActiveFlareBanner } from "@/components/ActiveFlareBanner";
import { EmergencySheet } from "@/components/EmergencySheet";
import { EndTripModal } from "@/components/EndTripModal";
import { FlareSheet } from "@/components/FlareBar";
import { GuardianAlertStack } from "@/components/GuardianAlertStack";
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
import {
  filterVisibleSafetyAlerts,
  isWebPushSupported,
  urlBase64ToUint8Array,
} from "@/lib/guardianHelpers";
import {
  MAX_ACTIVE_GUIDE_PINS,
  canRoleManageGuidePins,
  filterActiveGuidePins,
} from "@/lib/guidePinHelpers";
import {
  ApiClientError,
  acknowledgeSafetyAlert,
  createOrRotateInvite,
  deletePushSubscriptions,
  endTrip,
  getTripState,
  listInvitations,
  mapErrorToUiState,
  mapTerminalReasonToUiState,
  registerPushSubscription,
  removeOrLeaveParticipant,
  revokeInvitation,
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
import { SERVER_WAKEUP_MESSAGE, useServerWakeupNotice } from "@/lib/serverWakeup";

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
  const [menuOpen, setMenuOpen] = useState(false);
  const [flareSheetOpen, setFlareSheetOpen] = useState(false);
  const [carListOpen, setCarListOpen] = useState(false);
  const [pinsSheetOpen, setPinsSheetOpen] = useState(false);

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
  const [initialStateLoading, setInitialStateLoading] = useState(false);
  const [participantsById, setParticipantsById] = useState<Record<string, ParticipantDto>>({});
  const [flaresById, setFlaresById] = useState<Record<string, RoadFlareDto>>({});
  const [guidePinsById, setGuidePinsById] = useState<Record<string, GuideWaypointDto>>({});
  const [safetyAlertsById, setSafetyAlertsById] = useState<Record<string, SafetyAlertDto>>({});
  const [busyAlertId, setBusyAlertId] = useState<string | null>(null);
  const [emergencySheetOpen, setEmergencySheetOpen] = useState(false);

  // SAFE_TRIP individual guardian link management (CREATOR)
  const [guardianInvites, setGuardianInvites] = useState<TripInviteSummaryDto[]>([]);
  const [loadingGuardianInvites, setLoadingGuardianInvites] = useState(false);
  const [latestGuardianInvite, setLatestGuardianInvite] = useState<{
    label: string;
    inviteUrl: string;
  } | null>(null);
  const [creatingGuardianInvite, setCreatingGuardianInvite] = useState(false);
  const [guardianInviteError, setGuardianInviteError] = useState<string | null>(null);
  const [revokingGuardianInviteId, setRevokingGuardianInviteId] = useState<string | null>(null);

  // Web Push opt-in state (GUARDIAN)
  const [webPushAvailable, setWebPushAvailable] = useState(false);
  const [pushSubscribed, setPushSubscribed] = useState(false);
  const [pushBusy, setPushBusy] = useState(false);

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
  const vapidPublicKey = (process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY ?? "").trim();

  // Restore saved session strictly from localStorage on mount (CLIENT_SPEC.md §2).
  useEffect(() => {
    setInAppBrowser(detectInAppWebview(navigator.userAgent));
    setWebPushAvailable(isWebPushSupported(vapidPublicKey));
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
  }, [roomId, vapidPublicKey]);

  // 1-second UI tick driving freshness badges, GPS pause timers, and flare/pin auto-expiry.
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

  // Auto-recover from PERMISSION_DENIED when user switches Geolocation back to Allow (Safari-safe).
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

    const nextAlerts: Record<string, SafetyAlertDto> = {};
    for (const alert of nextSnap.activeSafetyAlerts) {
      nextAlerts[alert.id] = alert;
    }
    setSafetyAlertsById(nextAlerts);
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
      setFlareSheetOpen(false);
      setEmergencySheetOpen(false);
      setMenuOpen(false);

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
    setInitialStateLoading(true);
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
      })
      .finally(() => {
        if (!cancelled) setInitialStateLoading(false);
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
      setTransientError("Connection interrupted. Reconnecting...");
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

    socket.on(ServerToClientEvents.SAFETY_ALERT, (raw: unknown) => {
      const parsed = SafetyAlertEventSchema.safeParse(raw);
      if (!parsed.success) return;
      const { alert } = parsed.data;
      setSafetyAlertsById((prev) => {
        if (alert.status === "RESOLVED" || alert.status === "DISMISSED") {
          if (!(alert.id in prev)) return prev;
          const next = { ...prev };
          delete next[alert.id];
          return next;
        }
        return { ...prev, [alert.id]: alert };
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
      setTransientError(parsed.data.message);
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

  const handleStopSharing = useCallback(() => {
    trackerRef.current?.stop();
    setFlareSheetOpen(false);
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
      setInfoNotice("Guide link ready — share it privately with your co-pilot.");
    } catch (err) {
      if (err instanceof ApiClientError) {
        const ui = mapErrorToUiState(err.code);
        if (ui.clearSession) {
          handleTerminalExit(err.code);
          return;
        }
        setGuideInviteError(ui.description);
      } else {
        setGuideInviteError("Could not generate Guide link. Check your connection.");
      }
    } finally {
      setCreatingGuideInvite(false);
    }
  }, [session, creatingGuideInvite, handleTerminalExit]);

  const handlePrimeAudio = useCallback(() => {
    primeAudioContext(audioCtxRef);
  }, []);

  const loadGuardianInvites = useCallback(async () => {
    if (!session || session.role !== "CREATOR") return;
    setLoadingGuardianInvites(true);
    setGuardianInviteError(null);
    try {
      const res = await listInvitations(session.roomId, session.sessionToken);
      setGuardianInvites(res.invitations.filter((i) => i.purpose === "SAFE_TRIP_GUARDIAN"));
    } catch (err) {
      if (err instanceof ApiClientError) {
        const ui = mapErrorToUiState(err.code);
        if (ui.clearSession) {
          handleTerminalExit(err.code);
          return;
        }
        setGuardianInviteError(ui.description);
      } else {
        setGuardianInviteError("Could not load guardian links.");
      }
    } finally {
      setLoadingGuardianInvites(false);
    }
  }, [session, handleTerminalExit]);

  const handleCreateGuardianInvite = useCallback(
    async (label: string) => {
      if (!session || session.role !== "CREATOR" || creatingGuardianInvite) return;
      setCreatingGuardianInvite(true);
      setGuardianInviteError(null);
      try {
        const res = await createOrRotateInvite(session.roomId, session.sessionToken, {
          purpose: "SAFE_TRIP_GUARDIAN",
          label,
        });
        setLatestGuardianInvite({ label, inviteUrl: res.inviteUrl });
        await loadGuardianInvites();
      } catch (err) {
        if (err instanceof ApiClientError) {
          const ui = mapErrorToUiState(err.code);
          if (ui.clearSession) {
            handleTerminalExit(err.code);
            return;
          }
          setGuardianInviteError(ui.description);
        } else {
          setGuardianInviteError("Could not create guardian link. Check your connection.");
        }
      } finally {
        setCreatingGuardianInvite(false);
      }
    },
    [session, creatingGuardianInvite, handleTerminalExit, loadGuardianInvites]
  );

  const handleRevokeGuardianInvite = useCallback(
    async (inviteId: string) => {
      if (!session || session.role !== "CREATOR" || revokingGuardianInviteId) return;
      const confirmed = window.confirm(
        "Revoke this guardian's link? They will be disconnected immediately; other guardians will not be affected."
      );
      if (!confirmed) return;

      setRevokingGuardianInviteId(inviteId);
      setGuardianInviteError(null);
      try {
        const res = await revokeInvitation(session.roomId, inviteId, session.sessionToken);
        if (res.removedParticipantIds.length > 0) {
          setParticipantsById((prev) => {
            const next = { ...prev };
            for (const pid of res.removedParticipantIds) {
              delete next[pid];
            }
            return next;
          });
        }
        await loadGuardianInvites();
        setInfoNotice("Guardian access revoked.");
      } catch (err) {
        if (err instanceof ApiClientError) {
          const ui = mapErrorToUiState(err.code);
          if (ui.clearSession) {
            handleTerminalExit(err.code);
            return;
          }
          setGuardianInviteError(ui.description);
        } else {
          setGuardianInviteError("Could not revoke guardian link. Please retry.");
        }
      } finally {
        setRevokingGuardianInviteId(null);
      }
    },
    [session, revokingGuardianInviteId, handleTerminalExit, loadGuardianInvites]
  );

  const handleAcknowledgeSafetyAlert = useCallback(
    async (alertId: string, action: "ACKNOWLEDGE" | "DISMISS") => {
      if (!session || busyAlertId) return;
      setBusyAlertId(alertId);
      try {
        const res = await acknowledgeSafetyAlert(
          session.roomId,
          alertId,
          session.sessionToken,
          action
        );
        setSafetyAlertsById((prev) => {
          if (res.alert.status === "DISMISSED" || res.alert.status === "RESOLVED") {
            const next = { ...prev };
            delete next[alertId];
            return next;
          }
          return { ...prev, [alertId]: res.alert };
        });
      } catch (err) {
        if (err instanceof ApiClientError) {
          const ui = mapErrorToUiState(err.code);
          if (ui.clearSession) {
            handleTerminalExit(err.code);
            return;
          }
          setTransientError(ui.description);
        } else {
          setTransientError("Could not update alert. Please retry.");
        }
      } finally {
        setBusyAlertId(null);
      }
    },
    [session, busyAlertId, handleTerminalExit]
  );

  const handleToggleWebPush = useCallback(async () => {
    if (!session || !webPushAvailable || pushBusy) return;
    setPushBusy(true);
    setTransientError(null);
    try {
      if (pushSubscribed) {
        const reg = await navigator.serviceWorker.getRegistration("/push-sw.js");
        const existingSub = await reg?.pushManager.getSubscription();
        await deletePushSubscriptions(session.roomId, session.sessionToken, {
          ...(existingSub?.endpoint ? { endpoint: existingSub.endpoint } : {}),
        });
        await existingSub?.unsubscribe();
        setPushSubscribed(false);
        setInfoNotice("Push alerts turned off for this trip.");
        return;
      }

      const permission = await Notification.requestPermission();
      if (permission !== "granted") {
        setTransientError("Notification permission was not granted in your browser.");
        return;
      }

      const registration = await navigator.serviceWorker.register("/push-sw.js");
      const subscription =
        (await registration.pushManager.getSubscription()) ??
        (await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(vapidPublicKey),
        }));

      const json = subscription.toJSON();
      if (!subscription.endpoint || !json.keys?.p256dh || !json.keys?.auth) {
        throw new Error("Incomplete browser push subscription.");
      }

      await registerPushSubscription(session.roomId, session.sessionToken, {
        channel: "WEB_PUSH",
        endpoint: subscription.endpoint,
        keys: {
          p256dh: json.keys.p256dh,
          auth: json.keys.auth,
        },
      });
      setPushSubscribed(true);
      setInfoNotice("Advisory push alerts enabled for this Safe Trip.");
    } catch (err) {
      if (err instanceof ApiClientError) {
        setTransientError(mapErrorToUiState(err.code).description);
      } else {
        setTransientError("Could not update browser alerts right now.");
      }
    } finally {
      setPushBusy(false);
    }
  }, [session, webPushAvailable, pushBusy, pushSubscribed, vapidPublicKey]);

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
          setEndTripError("Could not end trip. Check your connection and retry.");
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
      "Leave this trip? Your live location will be erased immediately."
    );
    if (!confirmed) return;

    setMenuOpen(false);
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
      const confirmMsg =
        snapshot?.mode === "SAFE_TRIP"
          ? `Remove ${target.displayName} from this Safe Trip? Their private link will be revoked immediately; other guardians will not be affected.`
          : `Remove ${target.displayName} from this trip? Their live location will be erased and the invite link and code will rotate automatically.`;
      const confirmed = window.confirm(confirmMsg);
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
              ? `${target.displayName} removed · New code: ${nextShortCode}`
              : `${target.displayName} removed · Invite rotated.`
          );
        } else {
          setInfoNotice(`${target.displayName} removed.`);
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
          ? `Invite rotated · New code: ${nextShortCode}`
          : "Invite link rotated."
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
      setTransientError("Unable to copy code automatically.");
    }
  }, []);

  const handleGoHome = useCallback(() => {
    const sharingNow = geoStatus.state === "STARTING" || geoStatus.state === "SHARING";
    if (sharingNow) {
      const confirmed = window.confirm(
        "Going Home pauses live location sharing (you stay in the trip and can return anytime). Continue?"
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
            "Location is still blocked in site settings. Allow Location for DekhoRasta, then tap Retry or Reload."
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
      setFallbackCodeError("Enter a valid 6-character code (A–Z, 2–9).");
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
    return (
      participants.find((p) => p.id === session.participantId && p.location !== null) ?? null
    );
  }, [participants, session]);

  const visibleActiveFlares = useMemo(() => {
    return filterActiveFlares(Object.values(flaresById), nowMs, serverOffsetMs);
  }, [flaresById, nowMs, serverOffsetMs]);

  const visibleActiveGuidePins = useMemo(() => {
    return filterActiveGuidePins(Object.values(guidePinsById), nowMs, serverOffsetMs);
  }, [guidePinsById, nowMs, serverOffsetMs]);

  const visibleSafetyAlerts = useMemo(() => {
    return filterVisibleSafetyAlerts(Object.values(safetyAlertsById));
  }, [safetyAlertsById]);

  const primaryTraveler = useMemo(() => {
    return (
      participants.find((p) => p.role === "CREATOR" || p.role === "TRAVELER") ?? null
    );
  }, [participants]);

  const selfCoords = useMemo(() => {
    if (!session) return null;
    const selfLoc = participantsById[session.participantId]?.location;
    if (!selfLoc) return null;
    return { lat: selfLoc.lat, lng: selfLoc.lng };
  }, [participantsById, session]);

  const liveCarsCount = useMemo(() => {
    return participants.filter((p) => p.location !== null).length;
  }, [participants]);

  const showServerWakingUp = useServerWakeupNotice(
    initialStateLoading && !snapshot && !terminalError
  );

  if (!sessionChecked) {
    return (
      <main className="flex min-h-dvh items-center justify-center bg-slate-950 p-6 text-sm text-slate-300">
        Loading trip...
      </main>
    );
  }

  // Direct link to /trip/[roomId] with no saved session -> never call state API.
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
            Trip rooms are private to joined members. Ask for the invite link or enter the
            6-character code below.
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
              ← Back to DekhoRasta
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
            Return Home
          </Link>
        </div>
      </main>
    );
  }

  const isCreator = session.role === "CREATOR";
  const isGuardian = session.role === "GUARDIAN";
  const isGuideMeRoom = snapshot?.mode === "GUIDE_ME";
  const isSafeTripRoom = snapshot?.mode === "SAFE_TRIP";
  const canShare = canRoleShareLocation(session.role);
  const canSendFlare = canRoleSendFlare(session.role) && session.role !== "GUIDE";
  const canManageGuidePins = canRoleManageGuidePins(snapshot?.mode, session.role);
  const isSharingActive = geoStatus.state === "STARTING" || geoStatus.state === "SHARING";
  const effectiveShortCode = isSafeTripRoom ? null : (creatorShortCode ?? snapshot?.shortCode ?? null);
  const effectiveExpiresAt = snapshot?.expiresAt ?? session.expiresAt;
  const atGuidePinCap = visibleActiveGuidePins.length >= MAX_ACTIVE_GUIDE_PINS;
  const travelerBatteryPct = primaryTraveler?.location?.batteryPct ?? null;

  const carPillLabel =
    liveCarsCount > 0
      ? `${liveCarsCount} ${liveCarsCount === 1 ? "car" : "cars"} live · Tap to view`
      : `${participants.length} in trip · Tap to view`;

  return (
    <div className="relative h-dvh w-full overflow-hidden bg-slate-950 text-slate-100">
      {/* 100% Full-Bleed MapLibre Canvas */}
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

      {/* Floating Minimal Top Bar */}
      <header className="pointer-events-none absolute inset-x-3 top-3 z-30 flex items-center justify-between gap-2">
        {/* Left: Home Back Icon */}
        <button
          type="button"
          onClick={handleGoHome}
          aria-label="Back to Home"
          title="Return to Home (keeps you in this trip)"
          className="pointer-events-auto flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-2xl border border-slate-700/80 bg-slate-950/90 text-base font-semibold text-slate-100 shadow-lg backdrop-blur-xs hover:bg-slate-800"
        >
          ←
        </button>

        {/* Center: Trip Title + Tap-to-Copy Code Pill (+ Viewer pill ONLY when > 0) */}
        <div className="pointer-events-auto flex min-w-0 flex-1 items-center justify-center">
          <div className="flex max-w-full items-center gap-2 rounded-2xl border border-slate-700/80 bg-slate-950/90 px-3 py-1.5 shadow-lg backdrop-blur-xs">
            <span className="truncate text-xs font-bold text-slate-50 sm:text-sm">
              {snapshot?.title ?? "DekhoRasta"}
            </span>
            {effectiveShortCode ? (
              <button
                type="button"
                onClick={() => void handleCopyShortCode(effectiveShortCode)}
                title="Tap to copy 6-character join code"
                className="shrink-0 rounded-lg border border-emerald-500/40 bg-emerald-950/70 px-2 py-0.5 font-mono text-[11px] font-semibold text-emerald-300 hover:bg-emerald-900/70"
              >
                {copiedShortCode ? "Copied!" : `Code: ${effectiveShortCode}`}
              </button>
            ) : null}
            {viewerCount > 0 ? (
              <span
                title="Live viewers watching this trip"
                className="shrink-0 rounded-lg bg-slate-800/90 px-2 py-0.5 text-[11px] font-medium text-slate-200"
              >
                👁 {viewerCount} watching
              </span>
            ) : null}
            {isSafeTripRoom && travelerBatteryPct !== null ? (
              <span
                data-testid="traveler-battery-badge"
                title="Traveler phone battery (reported by OS)"
                className={`shrink-0 rounded-lg px-2 py-0.5 font-mono text-[11px] font-semibold ${
                  travelerBatteryPct < 12
                    ? "bg-red-950/90 text-red-200 ring-1 ring-red-500/50"
                    : "bg-slate-800/90 text-emerald-300"
                }`}
              >
                🔋 {travelerBatteryPct}%
              </span>
            ) : null}
          </div>
        </div>

        {/* Right: Invite Button (creator) + Overflow Menu (•••) */}
        <div className="pointer-events-auto relative flex shrink-0 items-center gap-1.5">
          {isCreator ? (
            <button
              type="button"
              onClick={() => {
                setMenuOpen(false);
                setRotateInviteError(null);
                setShareModalOpen(true);
                if (isSafeTripRoom) {
                  void loadGuardianInvites();
                }
              }}
              className="min-h-[44px] rounded-2xl bg-emerald-600 px-3.5 text-xs font-semibold text-white shadow-lg hover:bg-emerald-500"
            >
              {isSafeTripRoom ? "Guardians" : "Invite"}
            </button>
          ) : null}

          <button
            type="button"
            aria-label="Trip options"
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen((prev) => !prev)}
            className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-2xl border border-slate-700/80 bg-slate-950/90 text-sm font-bold tracking-widest text-slate-100 shadow-lg backdrop-blur-xs hover:bg-slate-800"
          >
            •••
          </button>

          {menuOpen ? (
            <div
              role="menu"
              aria-label="Trip menu"
              className="absolute right-0 top-[52px] z-40 w-48 overflow-hidden rounded-2xl border border-slate-700 bg-slate-900 p-1.5 shadow-2xl"
            >
              {isCreator ? (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    setEndTripError(null);
                    setEndModalOpen(true);
                  }}
                  className="flex min-h-[44px] w-full items-center rounded-xl px-3 text-left text-xs font-semibold text-red-300 hover:bg-red-950/70"
                >
                  End / Kill Room
                </button>
              ) : (
                <button
                  type="button"
                  role="menuitem"
                  disabled={leavingTrip}
                  onClick={() => void handleLeaveTrip()}
                  className="flex min-h-[44px] w-full items-center rounded-xl px-3 text-left text-xs font-semibold text-red-300 hover:bg-red-950/70 disabled:opacity-50"
                >
                  {leavingTrip ? "Leaving..." : "Leave Trip"}
                </button>
              )}

              <Link
                href="/privacy"
                role="menuitem"
                onClick={() => setMenuOpen(false)}
                className="flex min-h-[44px] w-full items-center rounded-xl px-3 text-left text-xs font-medium text-slate-200 hover:bg-slate-800"
              >
                Privacy &amp; Terms
              </Link>
            </div>
          ) : null}
        </div>
      </header>

      {/* Floating Contextual Alerts Stack (directly below header — renders only when relevant) */}
      <div className="pointer-events-none absolute inset-x-3 top-[64px] z-20 mx-auto flex max-w-lg flex-col gap-1.5">
        {isSafeTripRoom && visibleSafetyAlerts.length > 0 ? (
          <div className="pointer-events-auto">
            <GuardianAlertStack
              alerts={visibleSafetyAlerts}
              nowMs={nowMs}
              serverOffsetMs={serverOffsetMs}
              busyAlertId={busyAlertId}
              onAcknowledge={handleAcknowledgeSafetyAlert}
            />
          </div>
        ) : null}

        {visibleActiveFlares.length > 0 ? (
          <div className="pointer-events-auto overflow-hidden rounded-2xl border border-amber-500/40 shadow-xl">
            <ActiveFlareBanner
              flares={visibleActiveFlares}
              currentParticipantId={session.participantId}
              currentRole={session.role}
              nowMs={nowMs}
              serverOffsetMs={serverOffsetMs}
              onResolve={handleResolveFlare}
            />
          </div>
        ) : null}

        {/* Slim non-intrusive foreground disclosure pill while sharing GPS (ADR-001) */}
        {isSharingActive ? (
          <div className="pointer-events-auto mx-auto inline-flex items-center gap-2 rounded-full border border-emerald-500/40 bg-slate-950/88 px-3 py-1 text-[11px] text-emerald-200 shadow backdrop-blur-xs">
            <span className="h-2 w-2 rounded-full bg-emerald-400" aria-hidden="true" />
            <span>Keep screen open to share location</span>
            {geoStatus.lastAccuracyM !== null ? (
              <span className="text-slate-400">· ±{Math.round(geoStatus.lastAccuracyM)}m</span>
            ) : null}
          </div>
        ) : null}

        {/* Slim waking-up notice when Render Free API is cold-starting (>3s on initial load) */}
        {showServerWakingUp ? (
          <div
            role="status"
            aria-live="polite"
            className="pointer-events-auto rounded-xl border border-amber-500/45 bg-slate-950/92 px-3.5 py-2 text-center text-xs leading-relaxed text-amber-100 shadow-lg backdrop-blur-xs"
          >
            {SERVER_WAKEUP_MESSAGE}
          </div>
        ) : null}

        {/* Slim offline/reconnecting pill ONLY when disconnected */}
        {connectionBadge === "OFFLINE" || connectionBadge === "RECONNECTING" ? (
          <div className="pointer-events-auto mx-auto inline-flex items-center gap-1.5 rounded-full border border-amber-500/50 bg-amber-950/90 px-3 py-1 text-[11px] font-medium text-amber-100 shadow">
            {connectionBadge === "OFFLINE" ? "Offline" : "Reconnecting..."}
          </div>
        ) : null}

        {inAppBrowser ? (
          <div className="pointer-events-auto flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-600/60 bg-amber-950/92 px-3 py-2 text-xs text-amber-100 shadow-lg">
            <span>
              Opened in <strong>{inAppBrowser}</strong>. Open in Chrome or Safari for reliable GPS.
            </span>
            <button
              type="button"
              onClick={() => void handleCopyInviteForBrowser()}
              className="rounded-lg border border-amber-400/50 bg-amber-900/60 px-2.5 py-1 text-[11px] font-semibold text-amber-100 hover:bg-amber-800/70"
            >
              {copiedCurrentLink ? "Copied!" : "Copy link"}
            </button>
          </div>
        ) : null}

        {geoStatus.needsPreciseLocation ? (
          <div className="pointer-events-auto rounded-xl border border-amber-600/60 bg-amber-950/92 px-3 py-2 text-xs text-amber-100 shadow-lg">
            <div className="font-semibold">Turn on Precise Location</div>
            <p className="mt-0.5 text-[11px] text-amber-200/90">
              Android Chrome: Site settings → Location → Use precise location. iOS Safari: Settings
              → Location Services → Safari Websites → Precise Location ON.
            </p>
          </div>
        ) : null}

        {geoStatus.state === "PERMISSION_DENIED" ? (
          <div className="pointer-events-auto rounded-xl border border-red-700/80 bg-red-950/95 px-3 py-2.5 text-xs text-red-100 shadow-lg">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0 flex-1">
                <div className="font-semibold">Location Permission Denied</div>
                <p className="mt-0.5 text-[11px] text-red-200/90">
                  Allow Location in browser site settings, then tap <em>Check &amp; Retry</em> or{" "}
                  <em>Reload</em>.
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  disabled={permissionChecking}
                  onClick={() => void handleCheckPermissionAndRetry()}
                  className="min-h-[34px] rounded-lg bg-red-600 px-3 text-[11px] font-semibold text-white hover:bg-red-500 disabled:opacity-50"
                >
                  {permissionChecking ? "Checking..." : "Check & Retry"}
                </button>
                <button
                  type="button"
                  onClick={() => window.location.reload()}
                  className="min-h-[34px] rounded-lg border border-red-400/50 px-2.5 text-[11px] font-medium text-red-100 hover:bg-red-900"
                >
                  Reload
                </button>
              </div>
            </div>
          </div>
        ) : null}

        {geoStatus.errorMessage && geoStatus.state !== "PERMISSION_DENIED" ? (
          <div className="pointer-events-auto rounded-xl border border-amber-800/70 bg-amber-950/92 px-3 py-1.5 text-xs text-amber-200 shadow">
            {geoStatus.errorMessage}
          </div>
        ) : null}

        {infoNotice ? (
          <div className="pointer-events-auto flex items-center justify-between gap-2 rounded-xl border border-emerald-700/60 bg-emerald-950/92 px-3 py-1.5 text-xs text-emerald-100 shadow">
            <span>{infoNotice}</span>
            <button
              type="button"
              onClick={() => setInfoNotice(null)}
              className="shrink-0 rounded border border-emerald-500/40 px-2 py-0.5 text-[11px] text-emerald-200 hover:bg-emerald-900/60"
            >
              OK
            </button>
          </div>
        ) : null}

        {transientError ? (
          <div className="pointer-events-auto flex items-center justify-between gap-2 rounded-xl border border-amber-800/70 bg-amber-950/92 px-3 py-1.5 text-xs text-amber-200 shadow">
            <span>{transientError}</span>
            <button
              type="button"
              onClick={() => setTransientError(null)}
              className="shrink-0 rounded border border-amber-500/40 px-2 py-0.5 text-[11px] text-amber-200 hover:bg-amber-900/60"
            >
              Dismiss
            </button>
          </div>
        ) : null}
      </div>

      {/* Floating Bottom Map Dock (Progressive Disclosure) */}
      <div className="pointer-events-none absolute inset-x-3 bottom-3 z-30 mx-auto flex max-w-lg flex-col gap-2">
        {/* Guide Me Pin Composer / Active Pins Overlay (only visible when placing or viewing pins) */}
        {isGuideMeRoom ? (
          <div className="pointer-events-auto">
            <GuidePinDrawer
              socket={activeSocket}
              activePins={visibleActiveGuidePins}
              canManagePins={canManageGuidePins}
              pinPlacementMode={pinPlacementMode}
              pinsSheetOpen={pinsSheetOpen}
              draftCoords={draftPinCoords}
              selfCoords={selfCoords}
              nowMs={nowMs}
              serverOffsetMs={serverOffsetMs}
              onTogglePlacementMode={(next) => {
                setPinPlacementMode(next);
                if (next) setCarListOpen(false);
              }}
              onClosePinsSheet={() => setPinsSheetOpen(false)}
              onClearDraftCoords={() => setDraftPinCoords(null)}
              onExpirePin={handleExpireGuidePin}
            />
          </div>
        ) : null}

        {/* Collapsible Participant List Panel (expanded on tap) */}
        {carListOpen ? (
          <section
            aria-label="Trip participants"
            className="pointer-events-auto max-h-[42dvh] overflow-y-auto rounded-2xl border border-slate-700/80 bg-slate-950/94 p-3 shadow-2xl backdrop-blur-xs"
          >
            <div className="mb-2 flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-slate-200">
                In this trip ({participants.length})
              </span>
              <button
                type="button"
                onClick={() => setCarListOpen(false)}
                className="min-h-[32px] rounded-lg border border-slate-700 px-2.5 text-[11px] font-medium text-slate-300 hover:bg-slate-800"
              >
                Close
              </button>
            </div>

            <div className="space-y-1.5">
              {participants.map((p) => {
                const loc = p.location;
                const ages = loc ? computeDualAges(loc, nowMs, serverOffsetMs) : null;
                const statusBadge = ages ? formatDualAgeBadge(ages) : null;
                const isSelf = p.id === session.participantId;
                const isSelected = selectedParticipantId === p.id;
                const directDistanceLabel =
                  loc && activeReference?.location && p.id !== activeReference.id
                    ? formatDirectDistance(
                        haversineMeters(
                          activeReference.location.lat,
                          activeReference.location.lng,
                          loc.lat,
                          loc.lng
                        )
                      )
                    : null;

                const statusDotColor =
                  statusBadge?.tone === "live"
                    ? "bg-emerald-400"
                    : statusBadge?.tone === "warn"
                      ? "bg-amber-400"
                      : statusBadge?.tone === "stale"
                        ? "bg-red-400"
                        : p.isOnline
                          ? "bg-slate-400"
                          : "bg-slate-600";

                const statusText = statusBadge
                  ? statusBadge.primaryLabel
                  : p.role === "GUIDE"
                    ? p.isOnline
                      ? "Guide online"
                      : "Guide offline"
                    : p.role === "GUARDIAN"
                      ? p.isOnline
                        ? "Guardian watching"
                        : "Guardian offline"
                      : p.role === "VIEWER"
                        ? p.isOnline
                          ? "Watching"
                          : "Offline"
                        : p.isOnline
                          ? "Not sharing GPS"
                          : "Offline";

                const lastSeenClock = new Date(p.lastSeenAt).toLocaleTimeString([], {
                  hour: "2-digit",
                  minute: "2-digit",
                  second: "2-digit",
                });

                return (
                  <div
                    key={p.id}
                    className={`flex items-center justify-between gap-2 rounded-xl border px-3 py-2.5 text-xs transition ${
                      isSelected
                        ? "border-sky-500/80 bg-slate-900"
                        : "border-slate-800 bg-slate-900/60 hover:border-slate-700"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedParticipantId((prev) => (prev === p.id ? null : p.id));
                        setCarListOpen(false);
                      }}
                      className="flex min-w-0 flex-1 items-center justify-between gap-2 text-left"
                    >
                      <div className="min-w-0">
                        <div className="truncate font-semibold text-slate-100">
                          {p.displayName}
                          {isSelf ? " (You)" : ""}
                          {p.vehicleInfo ? (
                            <span className="ml-1.5 font-normal text-slate-400">
                              · {p.vehicleInfo}
                            </span>
                          ) : null}
                        </div>
                        <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-slate-400">
                          <span
                            className={`h-2 w-2 shrink-0 rounded-full ${statusDotColor}`}
                            aria-hidden="true"
                          />
                          <span>{statusText}</span>
                          <span
                            className="text-[10px] text-slate-500"
                            title={`Last seen: ${p.lastSeenAt}`}
                          >
                            · {lastSeenClock}
                          </span>
                        </div>
                      </div>

                      {directDistanceLabel ? (
                        <span className="shrink-0 font-mono text-[11px] font-medium text-emerald-300">
                          {directDistanceLabel}
                        </span>
                      ) : null}
                    </button>

                    {isCreator && !isSelf ? (
                      <button
                        type="button"
                        disabled={removingPid === p.id}
                        onClick={() => void handleRemoveParticipant(p)}
                        className="min-h-[34px] shrink-0 rounded-lg border border-red-500/50 bg-red-950/60 px-2.5 text-[11px] font-semibold text-red-200 hover:bg-red-900/70 disabled:opacity-50"
                      >
                        {removingPid === p.id ? "..." : "Remove"}
                      </button>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </section>
        ) : null}

        {/* Floating Primary Action Row */}
        <div className="pointer-events-auto flex items-center justify-center gap-2">
          {/* Before GPS is active -> Single clean Share My Location CTA (Flare UI hidden!) */}
          {canShare && !isSharingActive ? (
            <button
              type="button"
              disabled={connectionBadge === "OFFLINE"}
              onClick={handleStartSharing}
              className="min-h-[52px] flex-1 rounded-2xl bg-emerald-600 px-5 text-sm font-semibold text-white shadow-xl transition hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-50"
            >
              Share My Location
            </button>
          ) : null}

          {/* Once GPS is active -> Floating Alert button (opens FlareSheet) + Stop Sharing */}
          {canShare && isSharingActive ? (
            <>
              {canSendFlare && selfCoords ? (
                <button
                  type="button"
                  onClick={() => {
                    primeAudioContext(audioCtxRef);
                    setFlareSheetOpen(true);
                  }}
                  className="min-h-[50px] flex-1 rounded-2xl bg-amber-500 px-4 text-sm font-bold text-slate-950 shadow-xl transition hover:bg-amber-400"
                >
                  🚨 Alert
                </button>
              ) : null}

              <button
                type="button"
                onClick={handleStopSharing}
                className="min-h-[50px] rounded-2xl border border-red-500/70 bg-red-950/92 px-4 text-xs font-semibold text-red-100 shadow-xl backdrop-blur-xs hover:bg-red-900"
              >
                {geoStatus.state === "STARTING" ? "Starting GPS..." : "Stop Sharing"}
              </button>
            </>
          ) : null}

          {/* Floating Drop Pin button for authorized GUIDE / CREATOR in GUIDE_ME rooms */}
          {canManageGuidePins && !pinPlacementMode ? (
            <button
              type="button"
              disabled={atGuidePinCap}
              onClick={() => {
                setCarListOpen(false);
                setPinPlacementMode(true);
              }}
              className="min-h-[50px] rounded-2xl bg-indigo-600 px-4 text-xs font-semibold text-white shadow-xl transition hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {atGuidePinCap ? "3 / 3 Pins" : "+ Drop Pin"}
            </button>
          ) : null}

          {/* SAFE_TRIP Guardian Web Push opt-in (hidden cleanly if browser/VAPID unavailable) */}
          {isSafeTripRoom && isGuardian && webPushAvailable ? (
            <button
              type="button"
              disabled={pushBusy}
              onClick={() => void handleToggleWebPush()}
              className={`min-h-[50px] rounded-2xl px-4 text-xs font-semibold shadow-xl transition disabled:opacity-50 ${
                pushSubscribed
                  ? "border border-emerald-500/60 bg-emerald-950/90 text-emerald-200 hover:bg-emerald-900"
                  : "border border-amber-500/60 bg-slate-950/92 text-amber-200 hover:bg-slate-900"
              }`}
            >
              {pushBusy ? "Saving..." : pushSubscribed ? "🔔 Alerts On" : "🔔 Enable Alerts"}
            </button>
          ) : null}

          {/* SAFE_TRIP Emergency Help sheet button (both Traveler and Guardian) */}
          {isSafeTripRoom ? (
            <button
              type="button"
              onClick={() => setEmergencySheetOpen(true)}
              className="min-h-[50px] rounded-2xl border border-red-500/70 bg-red-600 px-4 text-xs font-bold text-white shadow-xl transition hover:bg-red-500"
            >
              Emergency Help
            </button>
          ) : null}
        </div>

        {/* Compact Bottom Floating Pills: Collapsible Cars Pill + Guide Pins Pill */}
        <div className="pointer-events-auto flex flex-wrap items-center justify-center gap-2">
          <button
            type="button"
            aria-expanded={carListOpen}
            onClick={() => {
              setCarListOpen((prev) => !prev);
              setPinsSheetOpen(false);
            }}
            className="inline-flex min-h-[42px] items-center gap-2 rounded-full border border-slate-700/80 bg-slate-950/90 px-4 text-xs font-medium text-slate-200 shadow-lg backdrop-blur-xs hover:bg-slate-900"
          >
            <span
              className={`h-2 w-2 rounded-full ${liveCarsCount > 0 ? "bg-emerald-400" : "bg-slate-500"}`}
              aria-hidden="true"
            />
            <span>{carPillLabel}</span>
          </button>

          {isGuideMeRoom && visibleActiveGuidePins.length > 0 ? (
            <button
              type="button"
              aria-expanded={pinsSheetOpen}
              onClick={() => {
                setPinsSheetOpen((prev) => !prev);
                setCarListOpen(false);
              }}
              className="inline-flex min-h-[42px] items-center gap-1.5 rounded-full border border-indigo-500/60 bg-indigo-950/90 px-3.5 text-xs font-semibold text-indigo-100 shadow-lg backdrop-blur-xs hover:bg-indigo-900"
            >
              <span>
                Pins ({visibleActiveGuidePins.length}/{MAX_ACTIVE_GUIDE_PINS})
              </span>
            </button>
          ) : null}

          {!canShare && session.role === "GUIDE" ? (
            <span className="inline-flex min-h-[36px] items-center rounded-full border border-indigo-500/40 bg-slate-950/85 px-3 text-[11px] text-indigo-200">
              Co-pilot Guide mode
            </span>
          ) : null}
        </div>
      </div>

      {/* Flare Bottom Sheet (only accessible when sharing GPS) */}
      <FlareSheet
        open={flareSheetOpen}
        onClose={() => setFlareSheetOpen(false)}
        socket={activeSocket}
        coords={selfCoords}
        onUserGesture={handlePrimeAudio}
      />

      <ShareInviteModal
        open={shareModalOpen}
        onClose={() => setShareModalOpen(false)}
        title={snapshot?.title ?? "DekhoRasta"}
        mode={snapshot?.mode ?? "CONVOY"}
        inviteUrl={creatorInviteUrl}
        shortCode={effectiveShortCode}
        expiresAt={effectiveExpiresAt}
        onRotateInvite={isSafeTripRoom ? undefined : handleRotateInvite}
        rotating={rotatingInvite}
        rotateError={rotateInviteError}
        guideInviteUrl={guideInviteUrl}
        onCreateGuideInvite={isGuideMeRoom ? handleCreateGuideInvite : undefined}
        creatingGuideInvite={creatingGuideInvite}
        guideInviteError={guideInviteError}
        guardianInvites={guardianInvites}
        loadingGuardianInvites={loadingGuardianInvites}
        latestGuardianInvite={latestGuardianInvite}
        onCreateGuardianInvite={isSafeTripRoom ? handleCreateGuardianInvite : undefined}
        creatingGuardianInvite={creatingGuardianInvite}
        guardianInviteError={guardianInviteError}
        onRevokeGuardianInvite={isSafeTripRoom ? handleRevokeGuardianInvite : undefined}
        revokingGuardianInviteId={revokingGuardianInviteId}
      />

      <EmergencySheet
        open={emergencySheetOpen}
        onClose={() => setEmergencySheetOpen(false)}
        traveler={primaryTraveler}
      />

      <EndTripModal
        open={endModalOpen}
        onClose={() => setEndModalOpen(false)}
        title={snapshot?.title ?? "DekhoRasta"}
        submitting={endingTrip}
        error={endTripError}
        onConfirmAction={handleConfirmEndTrip}
      />
    </div>
  );
}
