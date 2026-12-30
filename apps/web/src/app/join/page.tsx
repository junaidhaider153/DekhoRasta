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
  getTripState,
  joinTrip,
  mapErrorToUiState,
  previewTrip,
  type UiErrorState,
} from "@/lib/apiClient";
import { detectInAppWebview } from "@/lib/geoTracker";
import {
  cleanupRoomClientState,
  clearPendingInvite,
  findMatchingActiveRoomSession,
  listActiveRoomSessions,
  normalizeShortCodeInput,
  parseInviteFragment,
  readPendingInvite,
  savePendingInvite,
  saveRoomSession,
  type PendingInvite,
  type RoomSessionRecord,
} from "@/lib/sessionStorage";
import { SERVER_WAKEUP_MESSAGE, useServerWakeupNotice } from "@/lib/serverWakeup";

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
  const [existingRoomSession, setExistingRoomSession] = useState<RoomSessionRecord | null>(null);
  const [inAppBrowser, setInAppBrowser] = useState<string | null>(null);
  const [copiedInviteLink, setCopiedInviteLink] = useState(false);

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
  const showServerWakingUp = useServerWakeupNotice(initializing || joining);

  const loadPreview = useCallback(async (invite: PendingInvite) => {
    setPreview(null);
    setPreviewError(null);
    setExistingRoomSession(null);
    try {
      const data = await previewTrip(
        invite.kind === "token" ? { inviteToken: invite.value } : { shortCode: invite.value }
      );
      setPreview(data);

      // Duplicate-join guard: check whether this device already holds an active session for this room.
      const savedSessions = listActiveRoomSessions();
      const matched = findMatchingActiveRoomSession(savedSessions, invite, data);
      if (matched) {
        try {
          await getTripState(matched.roomId, matched.sessionToken);
          setExistingRoomSession(matched);
        } catch (stateErr) {
          if (stateErr instanceof ApiClientError && mapErrorToUiState(stateErr.code).clearSession) {
            cleanupRoomClientState(matched.roomId);
          } else {
            // Keep match visible on transient network errors so user can still return.
            setExistingRoomSession(matched);
          }
        }
      }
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
    setInAppBrowser(detectInAppWebview(navigator.userAgent));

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

  async function handleCopyLinkForBrowser() {
    const shareUrl = pendingInvite
      ? `${window.location.origin}/join#${pendingInvite.kind === "token" ? "t" : "c"}=${encodeURIComponent(pendingInvite.value)}`
      : window.location.href;
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopiedInviteLink(true);
      setTimeout(() => setCopiedInviteLink(false), 2500);
    } catch {
      // Ignore clipboard failures in restricted webviews.
    }
  }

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
        title: response.snapshot.title,
        shortCode: pendingInvite.kind === "code" ? pendingInvite.value : undefined,
        lastSequence: 0,
        expiresAt: response.snapshot.expiresAt,
      });

      // Replace /join in history so browser Back returns cleanly to / instead of an empty /join screen.
      router.replace(`/trip/${response.roomId}`);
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
      <main className="mx-auto flex min-h-dvh max-w-md flex-col items-center justify-center gap-3 p-6 text-center">
        <p className="text-sm text-slate-300">Checking DekhoRasta trip invite...</p>
        {showServerWakingUp ? (
          <div
            role="status"
            aria-live="polite"
            className="rounded-xl border border-amber-500/40 bg-amber-950/45 px-4 py-3 text-xs leading-relaxed text-amber-100"
          >
            {SERVER_WAKEUP_MESSAGE}
          </div>
        ) : null}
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

  const isSafeTripPreview = preview.mode === "SAFE_TRIP";

  return (
    <main className="mx-auto flex min-h-dvh max-w-md flex-col justify-center gap-4 px-4 py-8">
      {/* In-app browser warning before joining (WhatsApp/Instagram/Facebook/LINE) */}
      {inAppBrowser ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-amber-700/60 bg-amber-950/70 px-4 py-3 text-xs text-amber-100 shadow">
          <span>
            Opened in <strong>{inAppBrowser}</strong>. Open in Chrome or Safari for reliable live
            GPS.
          </span>
          <button
            type="button"
            onClick={() => void handleCopyLinkForBrowser()}
            className="min-h-[36px] rounded-lg border border-amber-400/50 bg-amber-900/60 px-3 text-[11px] font-semibold text-amber-100 hover:bg-amber-800/70"
          >
            {copiedInviteLink ? "Copied!" : "Copy link"}
          </button>
        </div>
      ) : null}

      <div className="rounded-2xl border border-slate-800 bg-slate-900 p-6 shadow-xl">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-semibold uppercase tracking-wider text-emerald-400">
            DekhoRasta Invite
          </span>
          <span
            className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ring-1 ${
              isSafeTripPreview
                ? "bg-rose-950 text-rose-200 ring-rose-500/40"
                : preview.mode === "GUIDE_ME"
                  ? "bg-indigo-950 text-indigo-300 ring-indigo-500/40"
                  : "bg-emerald-950 text-emerald-300 ring-emerald-500/40"
            }`}
          >
            {isSafeTripPreview
              ? "Safe Trip · Guardian"
              : preview.mode === "GUIDE_ME"
                ? "Guide Me"
                : "Convoy"}
          </span>
        </div>

        <h1 className="mt-2 text-2xl font-bold tracking-tight text-slate-50">{preview.title}</h1>
        <p className="mt-1 text-xs text-slate-400">
          Temporary trip · Ends automatically around{" "}
          <strong className="text-slate-200">{expiresFormatted}</strong>
        </p>

        {/* Duplicate-join guard: offer direct return instead of creating a second participant row */}
        {existingRoomSession ? (
          <div className="mt-4 rounded-xl border border-emerald-500/60 bg-emerald-950/45 p-3.5 text-xs text-emerald-100">
            <div className="font-semibold text-emerald-200">You&apos;re already in this trip</div>
            <p className="mt-1 text-emerald-100/90">
              Return to your existing map session instead of joining a second time.
            </p>
            <button
              type="button"
              onClick={() => {
                clearPendingInvite();
                router.replace(`/trip/${existingRoomSession.roomId}`);
              }}
              className="mt-3 min-h-[48px] w-full rounded-xl bg-emerald-600 px-4 text-sm font-semibold text-white hover:bg-emerald-500"
            >
              You&apos;re already in this trip — Return to map
            </button>
          </div>
        ) : null}

        <div className="mt-4 rounded-xl border border-slate-800 bg-slate-950/70 p-3 text-xs text-slate-300">
          <div className="font-semibold text-slate-100">Location &amp; Privacy Disclosure</div>
          <p className="mt-1 leading-relaxed text-slate-300">
            {isSafeTripPreview
              ? "You are joining as a private Guardian to follow this traveler's live trip and receive advisory check-in alerts. Your own location is never shared, and the traveler can revoke access at any time."
              : "Only members of this temporary trip room can see your live position. No permanent GPS route history is saved, and all active locations clear when the trip ends or expires. Browser tracking pauses when your screen locks."}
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
              placeholder={isSafeTripPreview ? "e.g. Abbu, Ammi" : "e.g. Bilal (Silver Corolla)"}
              className="min-h-[48px] w-full rounded-xl border border-slate-700 bg-slate-950 px-3.5 text-sm text-slate-50 placeholder:text-slate-500 focus:border-emerald-500 focus:outline-none"
            />
          </label>

          {!isSafeTripPreview ? (
            <>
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

              {/* Role Toggle (UI_SPEC.md Screen 2 — hidden on Guardian links) */}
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
            </>
          ) : null}

          <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-slate-800 bg-slate-950/50 p-3 text-xs text-slate-300">
            <input
              type="checkbox"
              checked={consentChecked}
              onChange={(e) => setConsentChecked(e.target.checked)}
              className="mt-0.5 h-4 w-4 rounded border-slate-600 accent-emerald-500"
            />
            <span>
              {isSafeTripPreview
                ? "I agree to view this temporary Safe Trip as a Guardian. DekhoRasta alerts are advisory check-ins only and do not contact emergency services automatically."
                : requestedRole === "TRAVELER"
                  ? "I agree to join this temporary room. My live location will be visible to room members only while I keep this screen open."
                  : "I agree to join this temporary room in View Only mode and will not share my location."}
            </span>
          </label>

          {showServerWakingUp ? (
            <div
              role="status"
              aria-live="polite"
              className="rounded-xl border border-amber-500/40 bg-amber-950/45 p-3 text-xs leading-relaxed text-amber-100"
            >
              {SERVER_WAKEUP_MESSAGE}
            </div>
          ) : null}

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
            {joining
              ? "Joining..."
              : isSafeTripPreview
                ? "Join as Guardian"
                : "Join Trip Room"}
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
