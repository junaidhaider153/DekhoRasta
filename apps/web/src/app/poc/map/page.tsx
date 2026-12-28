"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { io, type Socket } from "socket.io-client";
import {
  ClientToServerEvents,
  LocationClearedEventSchema,
  ParticipantStatusEventSchema,
  ServerToClientEvents,
  TripErrorPayloadSchema,
  TripLocationEventSchema,
  TripStateEventSchema,
  classifyAccuracy,
  haversineMeters,
  type ParticipantDto,
} from "@rastalive/contracts";
import { LiveTripMap } from "@/components/LiveTripMap";
import {
  GeoTracker,
  detectInAppWebview,
  type GeoTrackerStatus,
  type LocationUpdatePayload,
} from "@/lib/geoTracker";
import {
  computeDualAges,
  formatDirectDistance,
  parsePocKeyFromHash,
} from "@/lib/pocMapHelpers";

const DEFAULT_STYLE_URL = "https://tiles.openfreemap.org/styles/liberty";

type ConnectionStatus =
  | "IDLE"
  | "CONNECTING"
  | "CONNECTED"
  | "RECONNECTING"
  | "UNAUTHORIZED"
  | "ROOM_FULL"
  | "ERROR";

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

function generateClientLabel(): string {
  const bytes = new Uint8Array(2);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
  }
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
  return `Phone-${hex || "0001"}`;
}

export default function PocMapPage() {
  const [pocKey, setPocKey] = useState<string | null>(null);
  const [hashChecked, setHashChecked] = useState(false);
  const [inAppBrowser, setInAppBrowser] = useState<string | null>(null);
  const [copiedLink, setCopiedLink] = useState(false);
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>("IDLE");
  const [lastError, setLastError] = useState<string | null>(null);
  const [participantsById, setParticipantsById] = useState<Record<string, ParticipantDto>>({});
  const [referenceParticipantId, setReferenceParticipantId] = useState<string | null>(null);
  const [serverOffsetMs, setServerOffsetMs] = useState(0);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [geoStatus, setGeoStatus] = useState<GeoTrackerStatus>(INITIAL_GEO_STATUS);
  const [selfParticipantId, setSelfParticipantId] = useState<string | null>(null);

  const localDisplayNameRef = useRef<string | null>(null);
  const selfParticipantIdRef = useRef<string | null>(null);
  const serverOffsetRef = useRef(0);
  const hasConnectedOnceRef = useRef(false);
  const socketRef = useRef<Socket | null>(null);
  const trackerRef = useRef<GeoTracker | null>(null);

  const styleUrl = (process.env.NEXT_PUBLIC_MAP_STYLE_URL ?? DEFAULT_STYLE_URL).trim();
  const socketUrl = (process.env.NEXT_PUBLIC_SOCKET_URL ?? "http://localhost:4000")
    .trim()
    .replace(/\/+$/, "");

  // Read #k=<POC_KEY> once from hash fragment, strip it immediately, and detect in-app webviews.
  useEffect(() => {
    const parsedKey = parsePocKeyFromHash(window.location.hash);
    const hasQueryKey = new URLSearchParams(window.location.search).has("k");

    if (window.location.hash || hasQueryKey) {
      window.history.replaceState(null, "", window.location.pathname);
    }

    if (!localDisplayNameRef.current) {
      localDisplayNameRef.current = generateClientLabel();
    }

    setInAppBrowser(detectInAppWebview(navigator.userAgent));
    setPocKey(parsedKey);
    setHashChecked(true);
  }, []);

  // 1-second UI tick driving both connection age (receivedAt) and position age (capturedAt).
  useEffect(() => {
    const interval = setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => clearInterval(interval);
  }, []);

  const handleLocalEmit = useCallback((payload: LocationUpdatePayload) => {
    const selfId = selfParticipantIdRef.current;
    if (!selfId) return;

    const receivedAt = new Date(Date.now() + serverOffsetRef.current).toISOString();
    setParticipantsById((prev) => {
      const existing = prev[selfId];
      const nextLoc = {
        participantId: selfId,
        lat: payload.lat,
        lng: payload.lng,
        accuracyM: payload.accuracyM,
        speedMps: payload.speedMps ?? null,
        headingDeg: payload.headingDeg ?? null,
        batteryPct: payload.batteryPct ?? null,
        sequence: payload.sequence,
        capturedAt: payload.capturedAt,
        receivedAt,
      };
      if (!existing) {
        return {
          ...prev,
          [selfId]: {
            id: selfId,
            displayName: localDisplayNameRef.current ?? "You",
            role: "TRAVELER",
            vehicleType: "CAR",
            vehicleInfo: null,
            isOnline: true,
            lastSeenAt: receivedAt,
            location: nextLoc,
          },
        };
      }
      return {
        ...prev,
        [selfId]: {
          ...existing,
          isOnline: true,
          lastSeenAt: receivedAt,
          location: nextLoc,
        },
      };
    });
  }, []);

  // Open PoC Socket.IO connection + attach GeoTracker ONLY when #k= key is present.
  useEffect(() => {
    if (!pocKey) return;

    setConnectionStatus("CONNECTING");
    setLastError(null);
    hasConnectedOnceRef.current = false;

    const displayName = localDisplayNameRef.current ?? generateClientLabel();
    localDisplayNameRef.current = displayName;

    const socket: Socket = io(socketUrl, {
      transports: ["websocket", "polling"],
      reconnection: true,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 5000,
      auth: {
        pocKey,
        displayName,
      },
    });
    socketRef.current = socket;

    const tracker = new GeoTracker({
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
      onStatusChange: (nextStatus) => setGeoStatus(nextStatus),
      onLocalEmit: handleLocalEmit,
      onVisibilityResume: () => {
        if (!socket.connected) {
          socket.connect();
        } else {
          socket.emit(ClientToServerEvents.TRIP_RESYNC, {});
        }
      },
    });
    trackerRef.current = tracker;

    socket.on("connect", () => {
      setConnectionStatus("CONNECTED");
      setLastError(null);
      if (hasConnectedOnceRef.current) {
        socket.emit(ClientToServerEvents.TRIP_RESYNC, {});
      }
      hasConnectedOnceRef.current = true;
    });

    socket.on("disconnect", () => {
      setConnectionStatus("RECONNECTING");
    });

    socket.on("connect_error", (err) => {
      if (err.message === "UNAUTHORIZED") {
        setConnectionStatus("UNAUTHORIZED");
        setLastError("Invalid PoC access key. Check the #k= fragment and reload.");
        tracker.stop({ emitStop: false });
        socket.disconnect();
      } else if (err.message === "ROOM_CAPACITY_REACHED") {
        setConnectionStatus("ROOM_FULL");
        setLastError("PoC room capacity reached.");
        tracker.stop({ emitStop: false });
        socket.disconnect();
      } else {
        setConnectionStatus("RECONNECTING");
        setLastError("Unable to reach realtime API. Retrying...");
      }
    });

    socket.on(ServerToClientEvents.TRIP_STATE, (raw: unknown) => {
      const parsed = TripStateEventSchema.safeParse(raw);
      if (!parsed.success) return;

      const serverTimeMs = Date.parse(parsed.data.snapshot.serverTime);
      if (Number.isFinite(serverTimeMs)) {
        const nextOffset = serverTimeMs - Date.now();
        serverOffsetRef.current = nextOffset;
        setServerOffsetMs(nextOffset);
      }

      const nextMap: Record<string, ParticipantDto> = {};
      for (const participant of parsed.data.snapshot.participants) {
        nextMap[participant.id] = participant;
        if (participant.displayName === displayName) {
          selfParticipantIdRef.current = participant.id;
          setSelfParticipantId(participant.id);
          if (participant.location) {
            tracker.syncSequenceFloor(participant.location.sequence);
          }
        }
      }
      setParticipantsById(nextMap);
    });

    socket.on(ServerToClientEvents.TRIP_LOCATION, (raw: unknown) => {
      const parsed = TripLocationEventSchema.safeParse(raw);
      if (!parsed.success) return;

      const serverTsMs = Date.parse(parsed.data.serverTimestamp);
      if (Number.isFinite(serverTsMs)) {
        const nextOffset = serverTsMs - Date.now();
        serverOffsetRef.current = nextOffset;
        setServerOffsetMs(nextOffset);
      }

      const loc = parsed.data.location;
      setParticipantsById((prev) => {
        const existing = prev[loc.participantId];
        const updated: ParticipantDto = existing
          ? {
              ...existing,
              isOnline: true,
              lastSeenAt: loc.receivedAt,
              location: loc,
            }
          : {
              id: loc.participantId,
              displayName: `Driver-${loc.participantId.slice(0, 6)}`,
              role: "TRAVELER",
              vehicleType: "CAR",
              vehicleInfo: null,
              isOnline: true,
              lastSeenAt: loc.receivedAt,
              location: loc,
            };
        return { ...prev, [loc.participantId]: updated };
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
          [participantId]: {
            ...existing,
            location: null,
          },
        };
      });
    });

    socket.on(ServerToClientEvents.PARTICIPANT_STATUS, (raw: unknown) => {
      const parsed = ParticipantStatusEventSchema.safeParse(raw);
      if (!parsed.success) return;

      const ev = parsed.data;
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

    socket.on(ServerToClientEvents.ERROR, (raw: unknown) => {
      const parsed = TripErrorPayloadSchema.safeParse(raw);
      if (!parsed.success) return;
      setLastError(`${parsed.data.code}: ${parsed.data.message}`);
    });

    return () => {
      tracker.stop();
      trackerRef.current = null;
      socket.removeAllListeners();
      socket.disconnect();
      socketRef.current = null;
    };
  }, [pocKey, socketUrl, handleLocalEmit]);

  const handleStartSharing = useCallback(() => {
    setLastError(null);
    trackerRef.current?.start();
  }, []);

  const handleStopSharing = useCallback(() => {
    trackerRef.current?.stop();
    const selfId = selfParticipantIdRef.current;
    if (selfId) {
      setParticipantsById((prev) => {
        const existing = prev[selfId];
        if (!existing) return prev;
        return {
          ...prev,
          [selfId]: { ...existing, location: null },
        };
      });
    }
  }, []);

  const handleCopyPocLink = useCallback(async () => {
    if (!pocKey || typeof window === "undefined") return;
    const url = `${window.location.origin}${window.location.pathname}#k=${encodeURIComponent(pocKey)}`;
    try {
      await navigator.clipboard.writeText(url);
      setCopiedLink(true);
      setTimeout(() => setCopiedLink(false), 2500);
    } catch {
      setLastError("Could not copy link automatically. Copy from your original invite message.");
    }
  }, [pocKey]);

  const participants = useMemo(() => {
    return Object.values(participantsById).sort((a, b) =>
      a.displayName.localeCompare(b.displayName)
    );
  }, [participantsById]);

  const activeReference = useMemo(() => {
    if (referenceParticipantId) {
      const found = participants.find(
        (p) => p.id === referenceParticipantId && p.location !== null
      );
      if (found) return found;
    }
    if (selfParticipantId) {
      const selfEntry = participants.find(
        (p) => p.id === selfParticipantId && p.location !== null
      );
      if (selfEntry) return selfEntry;
    }
    return participants.find((p) => p.location !== null) ?? null;
  }, [participants, referenceParticipantId, selfParticipantId]);

  if (!hashChecked) {
    return (
      <main className="flex min-h-dvh items-center justify-center bg-slate-950 p-6 text-sm text-slate-300">
        Initializing Phase 0 PoC map...
      </main>
    );
  }

  if (!pocKey) {
    return (
      <main className="mx-auto flex min-h-dvh max-w-md flex-col items-center justify-center gap-4 px-6 text-center">
        <div className="rounded-xl border border-amber-500/40 bg-slate-900 p-6 shadow-lg">
          <h1 className="text-lg font-semibold text-slate-50">Missing PoC Access Key</h1>
          <p className="mt-2 text-sm text-slate-300">
            Open this page with your PoC key in the URL fragment so it is never sent to a
            server or stored in query parameters:
          </p>
          <p className="mt-3 rounded bg-slate-950 px-3 py-2 font-mono text-xs text-emerald-400">
            /poc/map#k=&lt;POC_KEY&gt;
          </p>
        </div>
      </main>
    );
  }

  const isSharingActive = geoStatus.state === "STARTING" || geoStatus.state === "SHARING";
  const canStartSharing = connectionStatus === "CONNECTED" && !isSharingActive;
  const activeWithFixCount = participants.filter((p) => p.location !== null).length;

  return (
    <div className="flex h-dvh w-full flex-col bg-slate-950 text-slate-100">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-slate-900/95 px-4 py-2.5">
        <div className="flex items-center gap-2.5">
          <span className="text-sm font-semibold tracking-tight">DekhoRasta PoC</span>
          <span
            className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
              connectionStatus === "CONNECTED"
                ? "bg-emerald-950 text-emerald-300 ring-1 ring-emerald-500/40"
                : connectionStatus === "UNAUTHORIZED" || connectionStatus === "ROOM_FULL"
                  ? "bg-red-950 text-red-300 ring-1 ring-red-500/40"
                  : "bg-amber-950 text-amber-300 ring-1 ring-amber-500/40"
            }`}
          >
            {connectionStatus}
          </span>
          <span className="text-xs text-slate-400">
            {activeWithFixCount} active / {participants.length} connected
          </span>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={!canStartSharing}
            onClick={handleStartSharing}
            className={`rounded-md px-3 py-1.5 text-xs font-semibold transition ${
              canStartSharing
                ? "bg-emerald-600 text-white hover:bg-emerald-500"
                : "cursor-not-allowed border border-slate-700 bg-slate-800/60 text-slate-400"
            }`}
          >
            {geoStatus.state === "STARTING"
              ? "Acquiring GPS..."
              : geoStatus.state === "SHARING"
                ? "Sharing live"
                : "Share my location"}
          </button>
          <button
            type="button"
            disabled={!isSharingActive}
            onClick={handleStopSharing}
            className={`rounded-md px-3 py-1.5 text-xs font-medium transition ${
              isSharingActive
                ? "border border-red-500/60 bg-red-950/70 text-red-200 hover:bg-red-900/70"
                : "cursor-not-allowed border border-slate-800 bg-slate-900 text-slate-500"
            }`}
          >
            Stop sharing
          </button>
        </div>
      </header>

      {/* Honest foreground browser disclosure (ADR-001 / CLIENT_SPEC.md §4) */}
      {isSharingActive ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-emerald-900/60 bg-emerald-950/40 px-4 py-1.5 text-xs text-emerald-100">
          <span>
            Keep this screen open to share your location. Browser tracking pauses if the screen
            locks or you switch apps.
          </span>
          <div className="flex items-center gap-2 text-[11px]">
            <span className="rounded bg-slate-900/80 px-2 py-0.5 text-emerald-300">
              {geoStatus.wakeLockActive ? "Screen awake" : "Wake Lock unavailable"}
            </span>
            {geoStatus.lastAccuracyM !== null ? (
              <span className="rounded bg-slate-900/80 px-2 py-0.5 text-slate-200">
                GPS ±{Math.round(geoStatus.lastAccuracyM)}m
                {geoStatus.accuracyTier === "APPROXIMATE" ? " (approximate)" : ""}
              </span>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* Non-blocking in-app webview warning (CLIENT_SPEC.md §4) */}
      {inAppBrowser ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-700/50 bg-amber-950/60 px-4 py-1.5 text-xs text-amber-100">
          <span>
            Opened inside <strong>{inAppBrowser}</strong>. In-app browsers often restrict GPS —
            open in Chrome or Safari for reliable tracking.
          </span>
          <button
            type="button"
            onClick={() => void handleCopyPocLink()}
            className="rounded border border-amber-400/50 bg-amber-900/60 px-2.5 py-1 text-[11px] font-medium text-amber-100 hover:bg-amber-800/70"
          >
            {copiedLink ? "Copied!" : "Copy link"}
          </button>
        </div>
      ) : null}

      {/* Precise Location guidance when fixes stay >500m (CLIENT_SPEC.md §3.4 / FR-24) */}
      {geoStatus.needsPreciseLocation ? (
        <div className="border-b border-amber-700/60 bg-amber-950/80 px-4 py-2 text-xs text-amber-100">
          <div className="font-semibold">Turn on Precise Location</div>
          <p className="mt-0.5 text-amber-200/90">
            Your browser is only returning coarse location (&gt;500m).{" "}
            <strong>Android Chrome:</strong> Site settings → Location → turn on{" "}
            <em>Use precise location</em>. <strong>iOS Safari:</strong> Settings → Privacy &amp;
            Security → Location Services → Safari Websites → enable <em>Precise Location</em>.
          </p>
        </div>
      ) : null}

      {/* Permission denied recovery instructions (CLIENT_SPEC.md §7) */}
      {geoStatus.state === "PERMISSION_DENIED" ? (
        <div className="border-b border-red-800/70 bg-red-950/80 px-4 py-2 text-xs text-red-100">
          <div className="font-semibold">Location Permission Denied</div>
          <p className="mt-0.5 text-red-200/90">
            <strong>Android Chrome:</strong> Tap the tune/lock icon in the address bar →
            Permissions → Location → Allow, then tap <em>Share my location</em>.{" "}
            <strong>iOS Safari:</strong> Settings → Privacy &amp; Security → Location Services →
            Safari Websites → While Using the App, then reload.
          </p>
        </div>
      ) : null}

      {geoStatus.errorMessage && geoStatus.state !== "PERMISSION_DENIED" ? (
        <div className="border-b border-amber-900/60 bg-amber-950/60 px-4 py-1.5 text-xs text-amber-200">
          {geoStatus.errorMessage}
        </div>
      ) : null}

      {lastError ? (
        <div className="border-b border-red-900/60 bg-red-950/70 px-4 py-1.5 text-xs text-red-200">
          {lastError}
        </div>
      ) : null}

      <div className="relative min-h-0 flex-1">
        <LiveTripMap
          participants={participants}
          nowMs={nowMs}
          serverOffsetMs={serverOffsetMs}
          styleUrl={styleUrl}
          referenceParticipantId={activeReference?.id ?? null}
        />
      </div>

      <section
        aria-label="Participants status"
        className="max-h-48 overflow-y-auto border-t border-slate-800 bg-slate-900/95 px-3 py-2"
      >
        <div className="mb-1.5 flex items-center justify-between text-[11px] text-slate-400">
          <span>
            Participants (tap a card to measure{" "}
            <strong className="font-medium text-slate-200">Direct distance</strong> from it)
          </span>
          <span>Foreground web PoC · in-memory only</span>
        </div>

        {participants.length === 0 ? (
          <p className="py-2 text-xs text-slate-400">
            No participants yet. Tap <strong>Share my location</strong> or run{" "}
            <code className="text-slate-200">scripts/fake_drivers.mjs</code>.
          </p>
        ) : (
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {participants.map((p) => {
              const loc = p.location;
              const ages = loc ? computeDualAges(loc, nowMs, serverOffsetMs) : null;
              const accTier = loc ? classifyAccuracy(loc.accuracyM, false) : null;
              const isSelf = p.id === selfParticipantId;
              const isReference = activeReference?.id === p.id;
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
                    : "—";

              return (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => setReferenceParticipantId(p.id)}
                  className={`flex flex-col gap-1 rounded-lg border px-3 py-2 text-left text-xs transition ${
                    isReference
                      ? "border-emerald-500/60 bg-slate-950"
                      : "border-slate-800 bg-slate-950/70 hover:border-slate-700"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-semibold text-slate-100">
                      {p.displayName}
                      {isSelf ? " (You)" : ""}
                    </span>
                    <span className="shrink-0 font-mono text-[11px] text-slate-300">
                      {directDistanceLabel}
                    </span>
                  </div>

                  {loc && ages ? (
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                      <span
                        className={`rounded px-1.5 py-0.5 font-medium ${
                          ages.freshness === "LIVE"
                            ? "bg-emerald-950 text-emerald-300"
                            : ages.freshness === "WEAK_SIGNAL"
                              ? "bg-amber-950 text-amber-300"
                              : "bg-red-950 text-red-300"
                        }`}
                      >
                        {ages.freshness} ({Math.round(ages.connectionAgeSec)}s)
                      </span>

                      {ages.positionStale ? (
                        <span className="rounded bg-red-950 px-1.5 py-0.5 font-medium text-red-200">
                          GPS not updating ({Math.round(ages.positionAgeSec)}s)
                        </span>
                      ) : (
                        <span className="text-slate-400">
                          Fix {Math.round(ages.positionAgeSec)}s ago
                        </span>
                      )}

                      {accTier === "APPROXIMATE" || accTier === "DEGRADED" ? (
                        <span className="rounded bg-slate-800 px-1.5 py-0.5 text-amber-200">
                          {accTier.toLowerCase()} (±{Math.round(loc.accuracyM)}m)
                        </span>
                      ) : null}
                    </div>
                  ) : (
                    <div className="text-[11px] text-slate-500">No GPS fix yet</div>
                  )}
                </button>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
