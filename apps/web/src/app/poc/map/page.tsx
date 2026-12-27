"use client";

import { useEffect, useMemo, useRef, useState } from "react";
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

export default function PocMapPage() {
  const [pocKey, setPocKey] = useState<string | null>(null);
  const [hashChecked, setHashChecked] = useState(false);
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>("IDLE");
  const [lastError, setLastError] = useState<string | null>(null);
  const [participantsById, setParticipantsById] = useState<Record<string, ParticipantDto>>({});
  const [referenceParticipantId, setReferenceParticipantId] = useState<string | null>(null);
  const [serverOffsetMs, setServerOffsetMs] = useState(0);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const hasConnectedOnceRef = useRef(false);

  const styleUrl = process.env.NEXT_PUBLIC_MAP_STYLE_URL ?? DEFAULT_STYLE_URL;
  const socketUrl = process.env.NEXT_PUBLIC_SOCKET_URL ?? "http://localhost:4000";

  // Read #k=<POC_KEY> once from hash fragment and immediately strip it from the address bar.
  useEffect(() => {
    const parsedKey = parsePocKeyFromHash(window.location.hash);
    const hasQueryKey = new URLSearchParams(window.location.search).has("k");

    if (window.location.hash || hasQueryKey) {
      window.history.replaceState(null, "", window.location.pathname);
    }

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

  // Open PoC Socket.IO connection ONLY when a #k= key was provided.
  useEffect(() => {
    if (!pocKey) return;

    setConnectionStatus("CONNECTING");
    setLastError(null);
    hasConnectedOnceRef.current = false;

    const socket: Socket = io(socketUrl, {
      transports: ["websocket", "polling"],
      reconnection: true,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 5000,
      auth: {
        pocKey,
        displayName: "Web-Viewer",
      },
    });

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
        socket.disconnect();
      } else if (err.message === "ROOM_CAPACITY_REACHED") {
        setConnectionStatus("ROOM_FULL");
        setLastError("PoC room capacity reached.");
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
        setServerOffsetMs(serverTimeMs - Date.now());
      }

      const nextMap: Record<string, ParticipantDto> = {};
      for (const participant of parsed.data.snapshot.participants) {
        nextMap[participant.id] = participant;
      }
      setParticipantsById(nextMap);
    });

    socket.on(ServerToClientEvents.TRIP_LOCATION, (raw: unknown) => {
      const parsed = TripLocationEventSchema.safeParse(raw);
      if (!parsed.success) return;

      const serverTsMs = Date.parse(parsed.data.serverTimestamp);
      if (Number.isFinite(serverTsMs)) {
        setServerOffsetMs(serverTsMs - Date.now());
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
      socket.removeAllListeners();
      socket.disconnect();
    };
  }, [pocKey, socketUrl]);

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
    return participants.find((p) => p.location !== null) ?? null;
  }, [participants, referenceParticipantId]);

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

  const activeWithFixCount = participants.filter((p) => p.location !== null).length;

  return (
    <div className="flex h-dvh w-full flex-col bg-slate-950 text-slate-100">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-slate-900/95 px-4 py-2.5">
        <div className="flex items-center gap-2.5">
          <span className="text-sm font-semibold tracking-tight">RastaLive PoC</span>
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

        {/* Clean T0.4 placeholder controls — browser GPS is wired in T0.4 */}
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled
            title="Foreground GPS sharing will be wired in Ticket T0.4"
            className="cursor-not-allowed rounded-md border border-slate-700 bg-slate-800/60 px-3 py-1.5 text-xs font-medium text-slate-400"
          >
            Share my location (T0.4)
          </button>
          <button
            type="button"
            disabled
            title="Stop sharing will be wired in Ticket T0.4"
            className="cursor-not-allowed rounded-md border border-slate-800 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-500"
          >
            Stop sharing
          </button>
        </div>
      </header>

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
            No participants yet. Start <code className="text-slate-200">scripts/fake_drivers.mjs</code>{" "}
            or open another device.
          </p>
        ) : (
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {participants.map((p) => {
              const loc = p.location;
              const ages = loc ? computeDualAges(loc, nowMs, serverOffsetMs) : null;
              const accTier = loc ? classifyAccuracy(loc.accuracyM, false) : null;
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
