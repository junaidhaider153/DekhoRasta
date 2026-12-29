"use client";

import { useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ShortCodeSchema, VehicleTypeSchema } from "@rastalive/contracts";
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

export default function HomePage() {
  const router = useRouter();

  // Create room state (CONVOY or GUIDE_ME; SAFE_TRIP remains P2-only)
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
      setCreateError("Enter your display name (1–40 characters).");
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
        inviteUrl: response.inviteUrl,
        shortCode: response.shortCode,
        lastSequence: 0,
        expiresAt: response.snapshot.expiresAt,
      });

      saveCreatorInviteCache(response.roomId, {
        inviteUrl: response.inviteUrl,
        shortCode: response.shortCode,
      });

      router.push(`/trip/${response.roomId}`);
    } catch (err) {
      if (err instanceof ApiClientError) {
        const ui = mapErrorToUiState(err.code);
        setCreateError(`${ui.title}: ${ui.description}`);
      } else {
        setCreateError("Could not create trip room. Please try again.");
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
      setJoinCodeError(
        "Enter a valid 6-character join code (letters A–Z and digits 2–9; no 0, O, 1, or I)."
      );
      return;
    }

    // Fragment-only navigation (never query params) per ADR-015 / CLIENT_SPEC.md §1.
    window.location.assign(`/join#c=${encodeURIComponent(parsed.data)}`);
  }

  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-2xl flex-col gap-6 px-4 py-8 sm:px-6">
      <header className="space-y-2 text-center">
        <div className="inline-flex items-center gap-2 rounded-full border border-emerald-500/30 bg-emerald-950/50 px-3 py-1 text-xs font-medium text-emerald-300">
          Ephemeral Live Convoy Map
        </div>
        <h1 className="text-3xl font-bold tracking-tight text-slate-50 sm:text-4xl">
          DekhoRasta
        </h1>
        <p className="mx-auto max-w-lg text-sm text-slate-300">
          One temporary trip room for every journey. Share a live convoy map with QR or a
          6-character code — zero accounts, zero permanent GPS history.
        </p>
      </header>

      {/* Active Trip Resume Banner(s) from localStorage (never puts tokens in URLs) */}
      {activeRooms.length > 0 ? (
        <section
          aria-label="Active trip rooms"
          className="space-y-2.5 rounded-2xl border border-emerald-500/50 bg-emerald-950/35 p-4 shadow-lg"
        >
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-bold text-emerald-200">Return to Active Trip</h2>
            <span className="text-[11px] text-emerald-300/80">Saved on this device</span>
          </div>
          <div className="space-y-2">
            {activeRooms.map((room) => (
              <div
                key={room.roomId}
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-emerald-800/60 bg-slate-950/80 px-3.5 py-3"
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-semibold text-slate-50">
                    {room.title ?? "Active Convoy Trip"}
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-slate-400">
                    <span className="rounded bg-slate-800 px-1.5 py-0.5 font-medium text-emerald-300">
                      {room.role}
                    </span>
                    {room.shortCode ? (
                      <span className="font-mono text-slate-300">Code: {room.shortCode}</span>
                    ) : null}
                  </div>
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
            ))}
          </div>
        </section>
      ) : null}

      {/* Join with 6-Char Code Card */}
      <section
        aria-label="Join with 6-character code"
        className="rounded-2xl border border-slate-800 bg-slate-900/90 p-5 shadow-lg"
      >
        <h2 className="text-base font-semibold text-slate-50">Join an Active Convoy</h2>
        <p className="mt-1 text-xs text-slate-400">
          Have a 6-character code from your convoy organiser? Enter it below.
        </p>

        <form onSubmit={handleJoinCodeSubmit} className="mt-3 flex flex-col gap-3 sm:flex-row">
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
            className="min-h-[52px] flex-1 rounded-xl border border-slate-700 bg-slate-950 px-4 text-center font-mono text-xl font-bold tracking-[0.25em] text-slate-50 placeholder:tracking-[0.2em] placeholder:text-slate-600 focus:border-emerald-500 focus:outline-none"
          />
          <button
            type="submit"
            className="min-h-[52px] rounded-xl bg-slate-100 px-6 text-sm font-semibold text-slate-950 transition hover:bg-white sm:w-40"
          >
            Preview &amp; Join
          </button>
        </form>

        {joinCodeError ? (
          <p role="alert" className="mt-2 text-xs text-red-300">
            {joinCodeError}
          </p>
        ) : null}
      </section>

      {/* Start a Trip Room Card */}
      <section
        aria-label="Start a Convoy Trip Room"
        className="rounded-2xl border border-slate-800 bg-slate-900/90 p-5 shadow-lg"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-semibold text-slate-50">Start a Trip Room</h2>
          <span className="text-[11px] text-slate-400">
            {selectedMode === "GUIDE_ME"
              ? "Up to 5 vehicles + 1 remote Guide"
              : "Up to 15 live vehicles"}
          </span>
        </div>

        {/* Mode Selector (UI_SPEC.md Screen 1 / ADR-016) */}
        <div className="mt-3 grid grid-cols-3 gap-2" role="radiogroup" aria-label="Trip mode">
          <button
            type="button"
            role="radio"
            aria-checked={selectedMode === "CONVOY"}
            onClick={() => setSelectedMode("CONVOY")}
            className={`min-h-[56px] rounded-xl border p-2.5 text-left transition ${
              selectedMode === "CONVOY"
                ? "border-emerald-500/70 bg-emerald-950/45 ring-1 ring-emerald-500/40"
                : "border-slate-800 bg-slate-950/60 hover:border-slate-700"
            }`}
          >
            <div
              className={`text-xs font-semibold ${
                selectedMode === "CONVOY" ? "text-emerald-300" : "text-slate-200"
              }`}
            >
              Convoy
            </div>
            <div className="mt-0.5 text-[11px] text-slate-400">Group drive</div>
          </button>

          <button
            type="button"
            role="radio"
            aria-checked={selectedMode === "GUIDE_ME"}
            onClick={() => setSelectedMode("GUIDE_ME")}
            className={`min-h-[56px] rounded-xl border p-2.5 text-left transition ${
              selectedMode === "GUIDE_ME"
                ? "border-indigo-500/80 bg-indigo-950/45 ring-1 ring-indigo-500/40"
                : "border-slate-800 bg-slate-950/60 hover:border-slate-700"
            }`}
          >
            <div
              className={`text-xs font-semibold ${
                selectedMode === "GUIDE_ME" ? "text-indigo-300" : "text-slate-200"
              }`}
            >
              Guide Me
            </div>
            <div className="mt-0.5 text-[11px] text-slate-400">Co-pilot pins</div>
          </button>

          <div
            aria-disabled="true"
            className="min-h-[56px] rounded-xl border border-slate-800 bg-slate-950/60 p-2.5 text-left opacity-60"
          >
            <div className="text-xs font-semibold text-slate-300">Safe Trip</div>
            <div className="mt-0.5 text-[11px] text-slate-400">Mobile app (P2)</div>
          </div>
        </div>

        <form onSubmit={(e) => void handleCreateSubmit(e)} className="mt-4 space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-200">
                Your Name <span className="text-red-400">*</span>
              </span>
              <input
                type="text"
                required
                maxLength={40}
                value={creatorDisplayName}
                onChange={(e) => setCreatorDisplayName(e.target.value)}
                placeholder="e.g. Junaid (Lead Car)"
                className="min-h-[48px] w-full rounded-xl border border-slate-700 bg-slate-950 px-3.5 text-sm text-slate-50 placeholder:text-slate-500 focus:border-emerald-500 focus:outline-none"
              />
            </label>

            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-200">
                Trip Title <span className="text-slate-400">(optional)</span>
              </span>
              <input
                type="text"
                maxLength={120}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="e.g. Lahore to Islamabad M-2"
                className="min-h-[48px] w-full rounded-xl border border-slate-700 bg-slate-950 px-3.5 text-sm text-slate-50 placeholder:text-slate-500 focus:border-emerald-500 focus:outline-none"
              />
            </label>
          </div>

          <div className="grid gap-4 sm:grid-cols-3">
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-200">Vehicle</span>
              <select
                value={vehicleType}
                onChange={(e) => setVehicleType(e.target.value as VehicleType)}
                className="min-h-[48px] w-full rounded-xl border border-slate-700 bg-slate-950 px-3 text-sm text-slate-50 focus:border-emerald-500 focus:outline-none"
              >
                {VEHICLE_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </label>

            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-200">
                Car / Note <span className="text-slate-400">(optional)</span>
              </span>
              <input
                type="text"
                maxLength={40}
                value={vehicleInfo}
                onChange={(e) => setVehicleInfo(e.target.value)}
                placeholder="e.g. White Civic"
                className="min-h-[48px] w-full rounded-xl border border-slate-700 bg-slate-950 px-3.5 text-sm text-slate-50 placeholder:text-slate-500 focus:border-emerald-500 focus:outline-none"
              />
            </label>

            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-200">Auto-Expire After</span>
              <select
                value={ttlHours}
                onChange={(e) => setTtlHours(Number(e.target.value))}
                className="min-h-[48px] w-full rounded-xl border border-slate-700 bg-slate-950 px-3 text-sm text-slate-50 focus:border-emerald-500 focus:outline-none"
              >
                {TTL_OPTIONS.map((h) => (
                  <option key={h} value={h}>
                    {h} hours
                  </option>
                ))}
              </select>
            </label>
          </div>

          {/* Optional Tap-on-Map Destination Picker */}
          <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-3.5">
            <div className="flex items-center justify-between gap-2">
              <div>
                <div className="text-xs font-semibold text-slate-200">
                  Destination Pin <span className="font-normal text-slate-400">(optional)</span>
                </div>
                <p className="text-[11px] text-slate-400">
                  Pin your meetup point on the map for 1-tap Google Maps directions.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowDestinationPicker((prev) => !prev)}
                className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800"
              >
                {showDestinationPicker ? "Hide map" : destinationCoords ? "Edit pin" : "Pin on map"}
              </button>
            </div>

            {showDestinationPicker || destinationCoords ? (
              <div className="mt-3 space-y-3">
                <label className="block space-y-1">
                  <span className="text-xs font-medium text-slate-300">Destination Label</span>
                  <input
                    type="text"
                    maxLength={160}
                    value={destinationLabel}
                    onChange={(e) => setDestinationLabel(e.target.value)}
                    placeholder="e.g. Bhera Service Area"
                    className="min-h-[44px] w-full rounded-lg border border-slate-700 bg-slate-900 px-3 text-sm text-slate-50 placeholder:text-slate-500 focus:border-emerald-500 focus:outline-none"
                  />
                </label>

                {showDestinationPicker ? (
                  <DestinationPickerMap
                    styleUrl={styleUrl}
                    value={destinationCoords}
                    onChange={(coords) => {
                      setDestinationCoords(coords);
                      if (coords && !destinationLabel.trim()) {
                        setDestinationLabel("Convoy Destination");
                      }
                    }}
                  />
                ) : null}
              </div>
            ) : null}
          </div>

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
              ? selectedMode === "GUIDE_ME"
                ? "Creating Guide Me Room..."
                : "Creating Convoy Room..."
              : selectedMode === "GUIDE_ME"
                ? "Create Guide Me Room"
                : "Create Convoy Room"}
          </button>

          <p className="text-center text-[11px] text-slate-400">
            Browser tracking works while this screen stays open. Only your latest position is
            kept while the room is active; no permanent location trail is stored.
          </p>
        </form>
      </section>

      <footer className="pb-2 text-center text-xs text-slate-500">
        <Link href="/privacy" className="underline decoration-slate-700 underline-offset-4 hover:text-slate-300">
          Privacy &amp; Terms
        </Link>
      </footer>
    </main>
  );
}
