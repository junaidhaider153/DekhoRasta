"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import type { GuideWaypointDto } from "@rastalive/contracts";
import {
  GUIDE_PIN_PRESETS,
  MAX_ACTIVE_GUIDE_PINS,
  MAX_GUIDE_PIN_LABEL_LENGTH,
  createPendingGuidePinAttempt,
  formatPinRemainingTime,
  sendDurableGuidePin,
  validateGuidePinLabel,
  type GuidePinAckSocketLike,
  type PendingGuidePinAttempt,
} from "@/lib/guidePinHelpers";
import type { LatLngPoint } from "@/lib/mapHelpers";

export interface GuidePinDrawerProps {
  socket: GuidePinAckSocketLike | null;
  activePins: GuideWaypointDto[];
  canManagePins: boolean;
  pinPlacementMode: boolean;
  draftCoords: LatLngPoint | null;
  nowMs: number;
  serverOffsetMs: number;
  onTogglePlacementMode: (active: boolean) => void;
  onClearDraftCoords: () => void;
  onExpirePin: (pinId: string) => void;
  onOpenGoogleMaps: (lat: number, lng: number) => void;
}

type PinSendState =
  | { phase: "IDLE" }
  | { phase: "SENDING"; attempt: PendingGuidePinAttempt }
  | { phase: "SENT"; label: string }
  | { phase: "FAILED"; attempt: PendingGuidePinAttempt; error: string };

export function GuidePinDrawer({
  socket,
  activePins,
  canManagePins,
  pinPlacementMode,
  draftCoords,
  nowMs,
  serverOffsetMs,
  onTogglePlacementMode,
  onClearDraftCoords,
  onExpirePin,
  onOpenGoogleMaps,
}: GuidePinDrawerProps) {
  const [label, setLabel] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);
  const [sendState, setSendState] = useState<PinSendState>({ phase: "IDLE" });

  const socketRef = useRef(socket);
  socketRef.current = socket;
  const sentTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (sentTimerRef.current) clearTimeout(sentTimerRef.current);
    };
  }, []);

  const dispatchAttempt = useCallback(
    async (attempt: PendingGuidePinAttempt) => {
      if (sentTimerRef.current) {
        clearTimeout(sentTimerRef.current);
        sentTimerRef.current = null;
      }
      setSendState({ phase: "SENDING", attempt });
      const res = await sendDurableGuidePin(socketRef.current, attempt);
      if (res.ok) {
        setSendState({ phase: "SENT", label: attempt.label });
        setLabel("");
        setValidationError(null);
        onClearDraftCoords();
        onTogglePlacementMode(false);
        sentTimerRef.current = setTimeout(() => {
          setSendState({ phase: "IDLE" });
        }, 2_500);
      } else {
        // Keep exact same idempotencyKey so Retry deduplicates cleanly on the server.
        setSendState({ phase: "FAILED", attempt, error: res.error });
      }
    },
    [onClearDraftCoords, onTogglePlacementMode]
  );

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setValidationError(null);

    if (activePins.length >= MAX_ACTIVE_GUIDE_PINS) {
      setValidationError(
        `Maximum ${MAX_ACTIVE_GUIDE_PINS} active Guide pins reached. Clear an existing pin first.`
      );
      return;
    }

    if (!draftCoords) {
      setValidationError("Tap anywhere on the map above to pick the pin spot first.");
      return;
    }

    const validated = validateGuidePinLabel(label);
    if (!validated.valid) {
      setValidationError(validated.error);
      return;
    }

    const attempt = createPendingGuidePinAttempt({
      label: validated.label,
      lat: draftCoords.lat,
      lng: draftCoords.lng,
    });
    void dispatchAttempt(attempt);
  }

  const atPinCap = activePins.length >= MAX_ACTIVE_GUIDE_PINS;
  const isSending = sendState.phase === "SENDING";

  // Non-guide members only see the drawer when active guide pins exist.
  if (!canManagePins && activePins.length === 0) {
    return null;
  }

  return (
    <section
      aria-label="Guide Me pins"
      className="mb-2.5 space-y-2 border-b border-indigo-900/60 pb-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-xs font-bold uppercase tracking-wide text-indigo-300">
            Guide Pins
          </span>
          <span
            className={`rounded-full px-2 py-0.5 font-mono text-[11px] font-semibold ${
              atPinCap
                ? "bg-amber-950 text-amber-200 ring-1 ring-amber-500/50"
                : "bg-indigo-950 text-indigo-200 ring-1 ring-indigo-500/40"
            }`}
          >
            {activePins.length} / {MAX_ACTIVE_GUIDE_PINS}
          </span>
        </div>

        {canManagePins ? (
          <button
            type="button"
            disabled={atPinCap && !pinPlacementMode}
            onClick={() => {
              setValidationError(null);
              if (pinPlacementMode) {
                onClearDraftCoords();
                onTogglePlacementMode(false);
              } else {
                onTogglePlacementMode(true);
              }
            }}
            className={`min-h-[40px] rounded-xl px-3.5 text-xs font-semibold transition ${
              pinPlacementMode
                ? "border border-indigo-400 bg-indigo-600 text-white hover:bg-indigo-500"
                : "border border-indigo-500/60 bg-indigo-950/80 text-indigo-100 hover:bg-indigo-900/80"
            } disabled:cursor-not-allowed disabled:opacity-45`}
          >
            {pinPlacementMode
              ? "Cancel Pin Drop"
              : atPinCap
                ? "3 / 3 Pins Active"
                : "+ Drop Turn Pin"}
          </button>
        ) : null}
      </div>

      {/* Send status & idempotent Retry bar */}
      {sendState.phase === "SENDING" ? (
        <div className="rounded-lg border border-sky-700/60 bg-sky-950/60 px-3 py-1.5 text-xs text-sky-200">
          Dropping Guide pin <strong>{sendState.attempt.label}</strong>...
        </div>
      ) : sendState.phase === "SENT" ? (
        <div className="rounded-lg border border-emerald-700/60 bg-emerald-950/60 px-3 py-1.5 text-xs text-emerald-200">
          Guide pin <strong>{sendState.label}</strong> shared with travelers (30m TTL).
        </div>
      ) : sendState.phase === "FAILED" ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-red-700/70 bg-red-950/80 px-3 py-2 text-xs text-red-100"
        >
          <span>
            <strong>Failed</strong> ({sendState.attempt.label}): {sendState.error}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void dispatchAttempt(sendState.attempt)}
              className="rounded-md bg-red-600 px-3 py-1 font-semibold text-white hover:bg-red-500"
            >
              Retry
            </button>
            <button
              type="button"
              onClick={() => setSendState({ phase: "IDLE" })}
              className="rounded-md border border-red-400/40 px-2 py-1 text-red-200 hover:bg-red-900/60"
            >
              Dismiss
            </button>
          </div>
        </div>
      ) : null}

      {/* Pin Drop Composer (visible while pinPlacementMode is active) */}
      {canManagePins && pinPlacementMode ? (
        <form
          onSubmit={handleSubmit}
          className="space-y-2.5 rounded-xl border border-indigo-500/50 bg-slate-950/90 p-3"
        >
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className={draftCoords ? "font-medium text-emerald-300" : "text-indigo-200"}>
              {draftCoords
                ? "Pin spot selected on map — add a short label below"
                : "Tap anywhere on the map above to place your Guide pin"}
            </span>
            <span className="shrink-0 font-mono text-[11px] text-slate-400">
              {label.length}/{MAX_GUIDE_PIN_LABEL_LENGTH}
            </span>
          </div>

          {/* 1-tap quick directional presets (UI_SPEC.md Screen 3) */}
          <div className="flex flex-wrap gap-1.5">
            {GUIDE_PIN_PRESETS.map((preset) => (
              <button
                key={preset}
                type="button"
                onClick={() => {
                  setLabel(preset);
                  setValidationError(null);
                }}
                className="min-h-[34px] rounded-lg border border-indigo-500/40 bg-indigo-950/60 px-2.5 text-[11px] font-medium text-indigo-100 hover:bg-indigo-900/70"
              >
                {preset}
              </button>
            ))}
          </div>

          <div className="flex gap-2">
            <input
              type="text"
              maxLength={MAX_GUIDE_PIN_LABEL_LENGTH}
              value={label}
              onChange={(e) => {
                setLabel(e.target.value);
                setValidationError(null);
              }}
              placeholder="e.g. Turn left at shell pump"
              aria-label="Guide pin label"
              className="min-h-[44px] flex-1 rounded-xl border border-slate-700 bg-slate-900 px-3 text-xs text-slate-50 placeholder:text-slate-500 focus:border-indigo-400 focus:outline-none"
            />
            <button
              type="submit"
              disabled={isSending || !draftCoords || label.trim().length === 0}
              className="min-h-[44px] shrink-0 rounded-xl bg-indigo-600 px-4 text-xs font-semibold text-white hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-45"
            >
              Drop Pin
            </button>
          </div>

          {validationError ? (
            <p role="alert" className="text-[11px] text-red-300">
              {validationError}
            </p>
          ) : null}
        </form>
      ) : null}

      {/* Active Guide Pins List (numbered #1..#3, 30-min countdown, 1-tap Google Maps + Expire) */}
      {activePins.length > 0 ? (
        <div className="flex gap-2 overflow-x-auto pb-0.5">
          {activePins.map((pin, index) => {
            const remaining = formatPinRemainingTime(pin.expiresAt, nowMs, serverOffsetMs);
            return (
              <div
                key={pin.id}
                className="flex min-w-[235px] shrink-0 flex-col gap-1.5 rounded-xl border border-indigo-500/45 bg-indigo-950/35 px-3 py-2 text-xs"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-indigo-500 font-mono text-[11px] font-bold text-white">
                      {index + 1}
                    </span>
                    <span className="truncate font-semibold text-slate-50">{pin.label}</span>
                  </div>
                  <span className="shrink-0 font-mono text-[10px] text-indigo-200">
                    {remaining}
                  </span>
                </div>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => onOpenGoogleMaps(pin.lat, pin.lng)}
                    className="min-h-[34px] flex-1 rounded-lg border border-amber-500/45 bg-amber-950/55 px-2.5 text-[11px] font-semibold text-amber-100 hover:bg-amber-900/60"
                  >
                    Open in Google Maps
                  </button>
                  {canManagePins ? (
                    <button
                      type="button"
                      onClick={() => onExpirePin(pin.id)}
                      className="min-h-[34px] shrink-0 rounded-lg border border-slate-700 bg-slate-900 px-2.5 text-[11px] font-medium text-slate-300 hover:bg-slate-800"
                    >
                      Clear
                    </button>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      ) : canManagePins ? (
        <p className="text-[11px] text-slate-400">
          No active Guide pins. Tap <strong>+ Drop Turn Pin</strong> to place up to 3 temporary
          directional pins (30-min auto-expiry).
        </p>
      ) : null}
    </section>
  );
}
