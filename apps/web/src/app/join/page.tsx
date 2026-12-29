"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  ShortCodeSchema,
  VehicleTypeSchema,
  type PreviewTripResponseSchema,
} from "@rastalive/contracts";
import type { z } from "zod";
import {
  ApiClientError,
  joinTrip,
  mapErrorToUiState,
  previewTrip,
  type UiErrorState,
} from "@/lib/apiClient";
import {
  clearPendingInvite,
  normalizeShortCodeInput,
  parseInviteFragment,
  readPendingInvite,
  savePendingInvite,
  saveRoomSession,
  type PendingInvite,
} from "@/lib/sessionStorage";

type PreviewData = z.infer<typeof PreviewTripResponseSchema>;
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

export default function JoinPage() {
  const router = useRouter();

  const [pendingInvite, setPendingInvite] = useState<PendingInvite | null>(null);
  const [initializing, setInitializing] = useState(true);
  const [preview, setPreview] = useState<PreviewData | null>(null);
  const [previewError, setPreviewError] = useState<UiErrorState | null>(null);

  // Manual code entry fallback when no valid invite is present
  const [manualCode, setManualCode] = useState("");
  const [manualCodeError, setManualCodeError] = useState<string | null>(null);

  // Join form fields
  const [displayName, setDisplayName] = useState("");
  const [vehicleType, setVehicleType] = useState<VehicleType>("CAR");
  const [vehicleInfo, setVehicleInfo] = useState("");
  const [requestedRole, setRequestedRole] = useState<"TRAVELER" | "VIEWER">("TRAVELER");
  const [consentChecked, setConsentChecked] = useState(false);
  const [joining, setJoining] = useState(false);
  const [joinError, setJoinError] = useState<UiErrorState | null>(null);

  const loadPreview = useCallback(async (invite: PendingInvite) => {
    setPreview(null);
    setPreviewError(null);
    try {
      const data = await previewTrip(
        invite.kind === "token" ? { inviteToken: invite.value } : { shortCode: invite.value }
      );
      setPreview(data);
    } catch (err) {
      if (err instanceof ApiClientError) {
        setPreviewError(mapErrorToUiState(err.code));
      } else {
        setPreviewError(mapErrorToUiState("NETWORK_ERROR"));
      }
    } finally {
      setInitializing(false);
    }
  }, []);

  // Read #t= or #c= once from hash, strip immediately with history.replaceState, and hold in sessionStorage.
  useEffect(() => {
    const hashInvite = parseInviteFragment(window.location.hash);
    const searchParams = new URLSearchParams(window.location.search);
    const hasUnsafeQueryParam = searchParams.has("t") || searchParams.has("c");

    if (window.location.hash || hasUnsafeQueryParam) {
      window.history.replaceState(null, "", window.location.pathname);
    }

    const activeInvite = hashInvite ?? readPendingInvite();
    if (hashInvite) {
      savePendingInvite(hashInvite);
    }

    setPendingInvite(activeInvite);

    if (activeInvite) {
      void loadPreview(activeInvite);
    } else {
      setInitializing(false);
    }
  }, [loadPreview]);

  function handleManualCodeSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setManualCodeError(null);

    const parsed = ShortCodeSchema.safeParse(normalizeShortCodeInput(manualCode));
    if (!parsed.success) {
      setManualCodeError("Enter a valid 6-character code (A–Z, 2–9; no 0, O, 1, I).");
      return;
    }

    const nextInvite: PendingInvite = { kind: "code", value: parsed.data };
    savePendingInvite(nextInvite);
    setPendingInvite(nextInvite);
    setInitializing(true);
    void loadPreview(nextInvite);
  }

  async function handleJoinSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!pendingInvite) return;
    setJoinError(null);

    const trimmedName = displayName.trim();
    if (!trimmedName) {
      setJoinError({
        title: "Display name required",
        description: "Enter the name other convoy members should see on the map.",
        clearSession: false,
        recoverable: true,
      });
      return;
    }

    if (!consentChecked) {
      setJoinError({
        title: "Consent required",
        description: "Confirm that you understand how temporary trip sharing works before joining.",
        clearSession: false,
        recoverable: true,
      });
      return;
    }

    setJoining(true);
    try {
      const response = await joinTrip({
        ...(pendingInvite.kind === "token"
          ? { inviteToken: pendingInvite.value }
          : { shortCode: pendingInvite.value }),
        displayName: trimmedName,
        requestedRole,
        vehicleType,
        vehicleInfo: vehicleInfo.trim() ? vehicleInfo.trim() : undefined,
      });

      clearPendingInvite();

      const selfMember = response.snapshot.participants.find(
        (p) => p.id === response.participantId
      );

      saveRoomSession({
        roomId: response.roomId,
        participantId: response.participantId,
        sessionToken: response.sessionToken,
        role: selfMember?.role ?? requestedRole,
        lastSequence: 0,
        expiresAt: response.snapshot.expiresAt,
      });

      router.push(`/trip/${response.roomId}`);
    } catch (err) {
      if (err instanceof ApiClientError) {
        setJoinError(mapErrorToUiState(err.code));
      } else {
        setJoinError(mapErrorToUiState("NETWORK_ERROR"));
      }
    } finally {
      setJoining(false);
    }
  }

  if (initializing) {
    return (
      <main className="mx-auto flex min-h-dvh max-w-md flex-col items-center justify-center p-6 text-center">
        <p className="text-sm text-slate-300">Checking DekhoRasta trip invite...</p>
      </main>
    );
  }

  if (!pendingInvite || previewError || !preview) {
    return (
      <main className="mx-auto flex min-h-dvh max-w-md flex-col justify-center gap-5 px-4 py-8">
        <div className="rounded-2xl border border-slate-800 bg-slate-900 p-6 shadow-lg">
          <div className="text-xs font-semibold uppercase tracking-wider text-emerald-400">
            DekhoRasta
          </div>
          <h1 className="mt-1 text-xl font-bold text-slate-50">
            {previewError ? previewError.title : "Enter a Trip Invite Code"}
          </h1>
          <p className="mt-2 text-sm text-slate-300">
            {previewError
              ? previewError.description
              : "Open a DekhoRasta invite link from your organiser or enter a 6-character code below."}
          </p>

          {previewError?.recoverable && pendingInvite ? (
            <button
              type="button"
              onClick={() => {
                setInitializing(true);
                void loadPreview(pendingInvite);
              }}
              className="mt-4 min-h-[48px] w-full rounded-xl bg-emerald-600 px-4 text-sm font-semibold text-white hover:bg-emerald-500"
            >
              Retry
            </button>
          ) : null}

          <form onSubmit={handleManualCodeSubmit} className="mt-5 space-y-3 border-t border-slate-800 pt-4">
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-300">6-Character Join Code</span>
              <input
                type="text"
                maxLength={6}
                autoCapitalize="characters"
                value={manualCode}
                onChange={(e) => {
                  setManualCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ""));
                  setManualCodeError(null);
                }}
                placeholder="K7M4P9"
                className="min-h-[50px] w-full rounded-xl border border-slate-700 bg-slate-950 px-4 text-center font-mono text-xl font-bold tracking-[0.25em] text-slate-50 placeholder:text-slate-600 focus:border-emerald-500 focus:outline-none"
              />
            </label>
            {manualCodeError ? <p className="text-xs text-red-300">{manualCodeError}</p> : null}
            <button
              type="submit"
              className="min-h-[48px] w-full rounded-xl bg-slate-100 px-4 text-sm font-semibold text-slate-950 hover:bg-white"
            >
              Check Code
            </button>
          </form>

          <div className="mt-4 flex items-center justify-center gap-3 text-xs">
            <Link href="/" className="font-medium text-emerald-400 hover:text-emerald-300">
              ← Back to DekhoRasta Home
            </Link>
            <span className="text-slate-700">·</span>
            <Link
              href="/privacy"
              className="text-slate-400 underline decoration-slate-700 underline-offset-4 hover:text-slate-200"
            >
              Privacy &amp; Terms
            </Link>
          </div>
        </div>
      </main>
    );
  }

  const expiresFormatted = Number.isFinite(Date.parse(preview.expiresAt))
    ? new Date(preview.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : preview.expiresAt;

  return (
    <main className="mx-auto flex min-h-dvh max-w-md flex-col justify-center gap-4 px-4 py-8">
      <div className="rounded-2xl border border-slate-800 bg-slate-900 p-6 shadow-xl">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-semibold uppercase tracking-wider text-emerald-400">
            DekhoRasta Invite
          </span>
          <span className="rounded-full bg-emerald-950 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-300 ring-1 ring-emerald-500/40">
            {preview.mode}
          </span>
        </div>

        <h1 className="mt-2 text-2xl font-bold tracking-tight text-slate-50">{preview.title}</h1>
        <p className="mt-1 text-xs text-slate-400">
          Temporary room · Auto-expires around <strong className="text-slate-200">{expiresFormatted}</strong>
        </p>

        <div className="mt-4 rounded-xl border border-slate-800 bg-slate-950/70 p-3 text-xs text-slate-300">
          <div className="font-semibold text-slate-100">Location &amp; Privacy Disclosure</div>
          <p className="mt-1 leading-relaxed text-slate-300">
            Only members of this temporary trip room can see your live position. No permanent GPS
            route history is saved, and all active locations clear when the trip ends or expires.
            Browser tracking pauses when your screen locks.
          </p>
        </div>

        <form onSubmit={(e) => void handleJoinSubmit(e)} className="mt-5 space-y-4">
          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-slate-200">
              Your Display Name <span className="text-red-400">*</span>
            </span>
            <input
              type="text"
              required
              maxLength={40}
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              placeholder="e.g. Bilal (Silver Corolla)"
              className="min-h-[48px] w-full rounded-xl border border-slate-700 bg-slate-950 px-3.5 text-sm text-slate-50 placeholder:text-slate-500 focus:border-emerald-500 focus:outline-none"
            />
          </label>

          <div className="grid grid-cols-2 gap-3">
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
              <span className="text-xs font-medium text-slate-200">Note (optional)</span>
              <input
                type="text"
                maxLength={40}
                value={vehicleInfo}
                onChange={(e) => setVehicleInfo(e.target.value)}
                placeholder="Car color/model"
                className="min-h-[48px] w-full rounded-xl border border-slate-700 bg-slate-950 px-3 text-sm text-slate-50 placeholder:text-slate-500 focus:border-emerald-500 focus:outline-none"
              />
            </label>
          </div>

          {/* Role Toggle (UI_SPEC.md Screen 2) */}
          <div className="space-y-1.5">
            <span className="text-xs font-medium text-slate-200">How are you joining?</span>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setRequestedRole("TRAVELER")}
                className={`min-h-[48px] rounded-xl border px-3 text-xs font-semibold transition ${
                  requestedRole === "TRAVELER"
                    ? "border-emerald-500 bg-emerald-950/60 text-emerald-200"
                    : "border-slate-700 bg-slate-950 text-slate-300 hover:border-slate-600"
                }`}
              >
                Share My Location
              </button>
              <button
                type="button"
                onClick={() => setRequestedRole("VIEWER")}
                className={`min-h-[48px] rounded-xl border px-3 text-xs font-semibold transition ${
                  requestedRole === "VIEWER"
                    ? "border-emerald-500 bg-emerald-950/60 text-emerald-200"
                    : "border-slate-700 bg-slate-950 text-slate-300 hover:border-slate-600"
                }`}
              >
                View Only
              </button>
            </div>
          </div>

          <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-slate-800 bg-slate-950/50 p-3 text-xs text-slate-300">
            <input
              type="checkbox"
              checked={consentChecked}
              onChange={(e) => setConsentChecked(e.target.checked)}
              className="mt-0.5 h-4 w-4 rounded border-slate-600 accent-emerald-500"
            />
            <span>
              I agree to join this temporary room.{" "}
              {requestedRole === "TRAVELER"
                ? "My live location will be visible to room members only while I keep this screen open."
                : "I am joining in View Only mode and will not share my location."}
            </span>
          </label>

          {joinError ? (
            <div
              role="alert"
              className="rounded-xl border border-red-800/70 bg-red-950/70 p-3 text-xs text-red-200"
            >
              <div className="font-semibold">{joinError.title}</div>
              <p className="mt-0.5">{joinError.description}</p>
            </div>
          ) : null}

          <button
            type="submit"
            disabled={joining}
            className="min-h-[54px] w-full rounded-xl bg-emerald-600 px-5 text-base font-semibold text-white shadow transition hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {joining ? "Joining Convoy..." : "Join Trip Room"}
          </button>
        </form>

        <div className="mt-4 flex items-center justify-center gap-3 text-xs">
          <Link href="/" className="font-medium text-slate-400 hover:text-slate-200">
            Cancel and return home
          </Link>
          <span className="text-slate-700">·</span>
          <Link
            href="/privacy"
            className="text-slate-400 underline decoration-slate-700 underline-offset-4 hover:text-slate-200"
          >
            Privacy &amp; Terms
          </Link>
        </div>
      </div>
    </main>
  );
}
