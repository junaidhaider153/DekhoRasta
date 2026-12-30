"use client";

import { useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ShortCodeSchema, VehicleTypeSchema, type ParticipantRole } from "@rastalive/contracts";
import type { z } from "zod";
import {
  DestinationPickerMap,
  type PickedCoordinates,
} from "@/components/DestinationPickerMap";
import {
  ApiClientError,
  createTrip,
  getTripState,
  mapErrorToUiState,
} from "@/lib/apiClient";
import {
  cleanupRoomClientState,
  listActiveRoomSessions,
  normalizeShortCodeInput,
  saveCreatorInviteCache,
  saveRoomSession,
  updateRoomSessionMetadata,
  type RoomSessionRecord,
} from "@/lib/sessionStorage";
import { SERVER_WAKEUP_MESSAGE, useServerWakeupNotice } from "@/lib/serverWakeup";

type VehicleType = z.infer<typeof VehicleTypeSchema>;

const VEHICLE_OPTIONS: Array<{ value: VehicleType; label: string }> = [
  { value: "CAR", label: "Car" },
  { value: "BIKE", label: "Bike" },
  { value: "VAN", label: "Van" },
  { value: "BUS", label: "Bus" },
  { value: "RICKSHAW", label: "Rickshaw" },
  { value: "WALKING", label: "Walking" },
  { value: "OTHER", label: "Other" },
];

const TTL_OPTIONS = [2, 4, 6, 8, 12, 24] as const;
const DEFAULT_STYLE_URL = "https://tiles.openfreemap.org/styles/liberty";

function humanRoleLabel(role: ParticipantRole): string | null {
  if (role === "CREATOR") return "Host";
  if (role === "GUIDE") return "Guide";
  if (role === "VIEWER") return "Viewer";
  return null;
}

export default function HomePage() {
  const router = useRouter();

  // Top-level 2-tab entry: Start Trip | Join with Code
  const [activeTab, setActiveTab] = useState<"start" | "join">("start");
  const [showMoreOptions, setShowMoreOptions] = useState(false);

  // Create room state (CONVOY or GUIDE_ME)
  const [selectedMode, setSelectedMode] = useState<"CONVOY" | "GUIDE_ME">("CONVOY");
  const [creatorDisplayName, setCreatorDisplayName] = useState("");
  const [title, setTitle] = useState("");
  const [vehicleType, setVehicleType] = useState<VehicleType>("CAR");
  const [vehicleInfo, setVehicleInfo] = useState("");
  const [ttlHours, setTtlHours] = useState<number>(4);
  const [showDestinationPicker, setShowDestinationPicker] = useState(false);
  const [destinationLabel, setDestinationLabel] = useState("");
  const [destinationCoords, setDestinationCoords] = useState<PickedCoordinates | null>(null);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const showServerWakingUp = useServerWakeupNotice(creating);

  // Active saved trip rooms discovered from localStorage (`rl:room:*`)
  const [activeRooms, setActiveRooms] = useState<RoomSessionRecord[]>([]);

  // Join by 6-char short code state
  const [joinCode, setJoinCode] = useState("");
  const [joinCodeError, setJoinCodeError] = useState<string | null>(null);

  const styleUrl = (process.env.NEXT_PUBLIC_MAP_STYLE_URL ?? DEFAULT_STYLE_URL).trim();

  // Discover unexpired saved trips on mount and validate/prune stale rooms gracefully.
  useEffect(() => {
    let cancelled = false;
    const saved = listActiveRoomSessions();
    setActiveRooms(saved);

    if (saved.length === 0) return;

    void Promise.all(
      saved.map(async (room) => {
        try {
          const snap = await getTripState(room.roomId, room.sessionToken);
          updateRoomSessionMetadata(room.roomId, {
            title: snap.title,
            shortCode: snap.shortCode ?? room.shortCode ?? null,
            expiresAt: snap.expiresAt,
          });
          if (!cancelled) {
            setActiveRooms((prev) =>
              prev.map((item) =>
                item.roomId === room.roomId
                  ? {
                      ...item,
                      title: snap.title,
                      shortCode: snap.shortCode ?? item.shortCode ?? null,
                      expiresAt: snap.expiresAt,
                    }
                  : item
              )
            );
          }
        } catch (err) {
          if (err instanceof ApiClientError && mapErrorToUiState(err.code).clearSession) {
            cleanupRoomClientState(room.roomId);
            if (!cancelled) {
              setActiveRooms((prev) => prev.filter((item) => item.roomId !== room.roomId));
            }
          }
          // Network/transient errors preserve localStorage so offline users never lose active trips.
        }
      })
    );

    return () => {
      cancelled = true;
    };
  }, []);

  function handleForgetRoom(roomId: string) {
    cleanupRoomClientState(roomId);
    setActiveRooms((prev) => prev.filter((item) => item.roomId !== roomId));
  }

  async function handleCreateSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setCreateError(null);

    const trimmedName = creatorDisplayName.trim();
    if (!trimmedName) {
      setCreateError("Enter your name (1–40 characters).");
      return;
    }

    const effectiveTitle =
      title.trim() ||
      (selectedMode === "GUIDE_ME" ? `${trimmedName}'s Guide Trip` : `${trimmedName}'s Convoy`);
    if (effectiveTitle.length < 2) {
      setCreateError("Trip title must be at least 2 characters.");
      return;
    }

    if (destinationCoords && !destinationLabel.trim()) {
      setCreateError("Add a short label for your pinned destination, or clear the pin.");
      return;
    }

    setCreating(true);
    try {
      const response = await createTrip({
        mode: selectedMode,
        title: effectiveTitle,
        creatorDisplayName: trimmedName,
        vehicleType,
        vehicleInfo: vehicleInfo.trim() ? vehicleInfo.trim() : undefined,
        ttlHours,
        destination: destinationCoords
          ? {
              label: destinationLabel.trim(),
              lat: destinationCoords.lat,
              lng: destinationCoords.lng,
            }
          : undefined,
      });

      saveRoomSession({
        roomId: response.roomId,
        participantId: response.participantId,
        sessionToken: response.sessionToken,
        role: "CREATOR",
        title: response.snapshot.title,
        inviteUrl: response.inviteUrl ?? undefined,
        shortCode: response.shortCode,
        lastSequence: 0,
        expiresAt: response.snapshot.expiresAt,
      });

      if (response.inviteUrl) {
        saveCreatorInviteCache(response.roomId, {
          inviteUrl: response.inviteUrl,
          shortCode: response.shortCode,
        });
      }

      router.push(`/trip/${response.roomId}`);
    } catch (err) {
      if (err instanceof ApiClientError) {
        const ui = mapErrorToUiState(err.code);
        setCreateError(`${ui.title}: ${ui.description}`);
      } else {
        setCreateError("Could not start trip. Please try again.");
      }
    } finally {
      setCreating(false);
    }
  }

  function handleJoinCodeSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setJoinCodeError(null);

    const normalized = normalizeShortCodeInput(joinCode);
    const parsed = ShortCodeSchema.safeParse(normalized);
    if (!parsed.success) {
      setJoinCodeError("Enter a valid 6-character code (letters A–Z and digits 2–9).");
      return;
    }

    // Fragment-only navigation (never query params) per ADR-015 / CLIENT_SPEC.md §1.
    window.location.assign(`/join#c=${encodeURIComponent(parsed.data)}`);
  }

  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-md flex-col justify-center gap-5 px-4 py-8">
      <header className="space-y-1.5 text-center">
        <h1 className="text-3xl font-bold tracking-tight text-slate-50">DekhoRasta</h1>
        <p className="text-sm text-slate-400">
          Temporary live trip map. No accounts, no saved location history.
        </p>
      </header>

      {/* Active Trip Resume Banner(s) from localStorage (never puts tokens in URLs) */}
      {activeRooms.length > 0 ? (
        <section
          aria-label="Active trip rooms"
          className="space-y-2 rounded-2xl border border-emerald-500/50 bg-emerald-950/35 p-4 shadow-lg"
        >
          <div className="text-xs font-semibold text-emerald-300">Return to active trip</div>
          <div className="space-y-2">
            {activeRooms.map((room) => {
              const roleBadge = humanRoleLabel(room.role);
              return (
                <div
                  key={room.roomId}
                  className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-emerald-800/60 bg-slate-950/85 px-3.5 py-3"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-semibold text-slate-50">
                      {room.title ?? "Active Trip"}
                    </div>
                    {roleBadge || room.shortCode ? (
                      <div className="mt-0.5 flex items-center gap-2 text-[11px] text-slate-400">
                        {roleBadge ? <span className="text-emerald-300">{roleBadge}</span> : null}
                        {room.shortCode ? (
                          <span className="font-mono text-slate-300">Code: {room.shortCode}</span>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => router.push(`/trip/${room.roomId}`)}
                      className="min-h-[44px] rounded-xl bg-emerald-600 px-4 text-xs font-semibold text-white hover:bg-emerald-500"
                    >
                      Return
                    </button>
                    <button
                      type="button"
                      onClick={() => handleForgetRoom(room.roomId)}
                      className="min-h-[44px] rounded-xl border border-slate-700 bg-slate-900 px-3 text-xs font-medium text-slate-300 hover:bg-slate-800"
                    >
                      Forget
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      ) : null}

      {/* Clean 2-Tab Entry Card: Start Trip | Join with Code */}
      <section className="rounded-2xl border border-slate-800 bg-slate-900/95 p-5 shadow-xl">
        <div
          role="tablist"
          aria-label="Start or join a trip"
          className="grid grid-cols-2 gap-1.5 rounded-xl bg-slate-950 p-1"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "start"}
            onClick={() => setActiveTab("start")}
            className={`min-h-[44px] rounded-lg text-sm font-semibold transition ${
              activeTab === "start"
                ? "bg-slate-800 text-slate-50 shadow-xs"
                : "text-slate-400 hover:text-slate-200"
            }`}
          >
            Start Trip
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "join"}
            onClick={() => setActiveTab("join")}
            className={`min-h-[44px] rounded-lg text-sm font-semibold transition ${
              activeTab === "join"
                ? "bg-slate-800 text-slate-50 shadow-xs"
                : "text-slate-400 hover:text-slate-200"
            }`}
          >
            Join with Code
          </button>
        </div>

        {activeTab === "start" ? (
          <form onSubmit={(e) => void handleCreateSubmit(e)} className="mt-5 space-y-4">
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-200">Your Name</span>
              <input
                type="text"
                required
                maxLength={40}
                value={creatorDisplayName}
                onChange={(e) => setCreatorDisplayName(e.target.value)}
                placeholder="e.g. Junaid"
                className="min-h-[52px] w-full rounded-xl border border-slate-700 bg-slate-950 px-4 text-base text-slate-50 placeholder:text-slate-500 focus:border-emerald-500 focus:outline-none"
              />
            </label>

            {/* Collapsed "More options" disclosure */}
            <div>
              <button
                type="button"
                aria-expanded={showMoreOptions}
                onClick={() => setShowMoreOptions((prev) => !prev)}
                className="flex min-h-[40px] w-full items-center justify-between rounded-xl border border-slate-800 bg-slate-950/60 px-3.5 text-xs font-medium text-slate-300 hover:border-slate-700 hover:text-slate-100"
              >
                <span>
                  More options
                  {selectedMode === "GUIDE_ME" ? " · Guide Me" : ""}
                  {destinationCoords ? " · Destination pinned" : ""}
                </span>
                <span aria-hidden="true" className="text-slate-400">
                  {showMoreOptions ? "▲" : "▼"}
                </span>
              </button>

              {showMoreOptions ? (
                <div className="mt-3 space-y-4 rounded-xl border border-slate-800 bg-slate-950/50 p-3.5">
                  {/* Trip Mode: Convoy | Guide Me */}
                  <div className="space-y-1.5">
                    <span className="text-xs font-medium text-slate-300">Trip Mode</span>
                    <div
                      className="grid grid-cols-2 gap-2"
                      role="radiogroup"
                      aria-label="Trip mode"
                    >
                      <button
                        type="button"
                        role="radio"
                        aria-checked={selectedMode === "CONVOY"}
                        onClick={() => setSelectedMode("CONVOY")}
                        className={`min-h-[48px] rounded-xl border p-2.5 text-left transition ${
                          selectedMode === "CONVOY"
                            ? "border-emerald-500/70 bg-emerald-950/45 ring-1 ring-emerald-500/40"
                            : "border-slate-800 bg-slate-950/70 hover:border-slate-700"
                        }`}
                      >
                        <div
                          className={`text-xs font-semibold ${
                            selectedMode === "CONVOY" ? "text-emerald-300" : "text-slate-200"
                          }`}
                        >
                          Convoy
                        </div>
                        <div className="mt-0.5 text-[11px] text-slate-400">Drive together</div>
                      </button>

                      <button
                        type="button"
                        role="radio"
                        aria-checked={selectedMode === "GUIDE_ME"}
                        onClick={() => setSelectedMode("GUIDE_ME")}
                        className={`min-h-[48px] rounded-xl border p-2.5 text-left transition ${
                          selectedMode === "GUIDE_ME"
                            ? "border-indigo-500/80 bg-indigo-950/45 ring-1 ring-indigo-500/40"
                            : "border-slate-800 bg-slate-950/70 hover:border-slate-700"
                        }`}
                      >
                        <div
                          className={`text-xs font-semibold ${
                            selectedMode === "GUIDE_ME" ? "text-indigo-300" : "text-slate-200"
                          }`}
                        >
                          Guide Me
                        </div>
                        <div className="mt-0.5 text-[11px] text-slate-400">Co-pilot turn pins</div>
                      </button>
                    </div>
                  </div>

                  {/* Trip Title */}
                  <label className="block space-y-1">
                    <span className="text-xs font-medium text-slate-300">
                      Trip Title <span className="text-slate-500">(optional)</span>
                    </span>
                    <input
                      type="text"
                      maxLength={120}
                      value={title}
                      onChange={(e) => setTitle(e.target.value)}
                      placeholder="e.g. Lahore to Islamabad M-2"
                      className="min-h-[44px] w-full rounded-lg border border-slate-700 bg-slate-950 px-3 text-sm text-slate-50 placeholder:text-slate-500 focus:border-emerald-500 focus:outline-none"
                    />
                  </label>

                  {/* Duration & Vehicle */}
                  <div className="grid grid-cols-2 gap-3">
                    <label className="block space-y-1">
                      <span className="text-xs font-medium text-slate-300">Duration</span>
                      <select
                        value={ttlHours}
                        onChange={(e) => setTtlHours(Number(e.target.value))}
                        className="min-h-[44px] w-full rounded-lg border border-slate-700 bg-slate-950 px-3 text-sm text-slate-50 focus:border-emerald-500 focus:outline-none"
                      >
                        {TTL_OPTIONS.map((h) => (
                          <option key={h} value={h}>
                            {h} hours
                          </option>
                        ))}
                      </select>
                    </label>

                    <label className="block space-y-1">
                      <span className="text-xs font-medium text-slate-300">Vehicle</span>
                      <select
                        value={vehicleType}
                        onChange={(e) => setVehicleType(e.target.value as VehicleType)}
                        className="min-h-[44px] w-full rounded-lg border border-slate-700 bg-slate-950 px-3 text-sm text-slate-50 focus:border-emerald-500 focus:outline-none"
                      >
                        {VEHICLE_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>

                  <label className="block space-y-1">
                    <span className="text-xs font-medium text-slate-300">
                      Car / Note <span className="text-slate-500">(optional)</span>
                    </span>
                    <input
                      type="text"
                      maxLength={40}
                      value={vehicleInfo}
                      onChange={(e) => setVehicleInfo(e.target.value)}
                      placeholder="e.g. White Civic"
                      className="min-h-[44px] w-full rounded-lg border border-slate-700 bg-slate-950 px-3 text-sm text-slate-50 placeholder:text-slate-500 focus:border-emerald-500 focus:outline-none"
                    />
                  </label>

                  {/* Optional Destination Pin picker */}
                  <div className="space-y-2 border-t border-slate-800 pt-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-medium text-slate-300">Destination Pin</span>
                      <button
                        type="button"
                        onClick={() => setShowDestinationPicker((prev) => !prev)}
                        className="min-h-[34px] rounded-lg border border-slate-700 bg-slate-900 px-3 text-xs font-medium text-slate-200 hover:bg-slate-800"
                      >
                        {showDestinationPicker
                          ? "Hide map"
                          : destinationCoords
                            ? "Edit pin"
                            : "Pin on map"}
                      </button>
                    </div>

                    {showDestinationPicker || destinationCoords ? (
                      <div className="space-y-2.5">
                        <input
                          type="text"
                          maxLength={160}
                          value={destinationLabel}
                          onChange={(e) => setDestinationLabel(e.target.value)}
                          placeholder="Destination label (e.g. Bhera Service Area)"
                          aria-label="Destination label"
                          className="min-h-[44px] w-full rounded-lg border border-slate-700 bg-slate-900 px-3 text-sm text-slate-50 placeholder:text-slate-500 focus:border-emerald-500 focus:outline-none"
                        />
                        {showDestinationPicker ? (
                          <DestinationPickerMap
                            styleUrl={styleUrl}
                            value={destinationCoords}
                            onChange={(coords) => {
                              setDestinationCoords(coords);
                              if (coords && !destinationLabel.trim()) {
                                setDestinationLabel("Meetup Spot");
                              }
                            }}
                          />
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                </div>
              ) : null}
            </div>

            {showServerWakingUp ? (
              <div
                role="status"
                aria-live="polite"
                className="rounded-xl border border-amber-500/40 bg-amber-950/45 px-3.5 py-2.5 text-xs leading-relaxed text-amber-100"
              >
                {SERVER_WAKEUP_MESSAGE}
              </div>
            ) : null}

            {createError ? (
              <div
                role="alert"
                className="rounded-xl border border-red-800/70 bg-red-950/70 px-3.5 py-2.5 text-xs text-red-200"
              >
                {createError}
              </div>
            ) : null}

            <button
              type="submit"
              disabled={creating}
              className={`min-h-[54px] w-full rounded-xl px-5 text-base font-semibold text-white shadow transition disabled:cursor-not-allowed disabled:opacity-60 ${
                selectedMode === "GUIDE_ME"
                  ? "bg-indigo-600 hover:bg-indigo-500"
                  : "bg-emerald-600 hover:bg-emerald-500"
              }`}
            >
              {creating
                ? "Starting..."
                : selectedMode === "GUIDE_ME"
                  ? "Start Guide Me"
                  : "Start Convoy"}
            </button>
          </form>
        ) : (
          <form onSubmit={handleJoinCodeSubmit} className="mt-5 space-y-4">
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-200">6-Character Trip Code</span>
              <input
                type="text"
                inputMode="text"
                autoCapitalize="characters"
                autoComplete="off"
                spellCheck={false}
                maxLength={6}
                value={joinCode}
                onChange={(e) => {
                  setJoinCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ""));
                  setJoinCodeError(null);
                }}
                placeholder="K7M4P9"
                aria-label="6-character trip code"
                className="min-h-[56px] w-full rounded-xl border border-slate-700 bg-slate-950 px-4 text-center font-mono text-2xl font-bold tracking-[0.28em] text-slate-50 placeholder:tracking-[0.22em] placeholder:text-slate-600 focus:border-emerald-500 focus:outline-none"
              />
            </label>

            {joinCodeError ? (
              <p role="alert" className="text-xs text-red-300">
                {joinCodeError}
              </p>
            ) : null}

            <button
              type="submit"
              className="min-h-[54px] w-full rounded-xl bg-emerald-600 px-5 text-base font-semibold text-white shadow transition hover:bg-emerald-500"
            >
              Join
            </button>
          </form>
        )}
      </section>

      <footer className="text-center text-xs text-slate-500">
        <Link
          href="/privacy"
          className="underline decoration-slate-700 underline-offset-4 hover:text-slate-300"
        >
          Privacy &amp; Terms
        </Link>
      </footer>
    </main>
  );
}
