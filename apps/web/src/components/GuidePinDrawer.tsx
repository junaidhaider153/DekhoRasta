"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { haversineMeters, type GuideWaypointDto } from "@rastalive/contracts";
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
import { formatDirectDistance, type LatLngPoint } from "@/lib/mapHelpers";

export interface GuidePinDrawerProps {
  socket: GuidePinAckSocketLike | null;
  activePins: GuideWaypointDto[];
  canManagePins: boolean;
  pinPlacementMode: boolean;
  pinsSheetOpen: boolean;
  draftCoords: LatLngPoint | null;
  selfCoords: LatLngPoint | null;
  nowMs: number;
  serverOffsetMs: number;
  onTogglePlacementMode: (active: boolean) => void;
  onClosePinsSheet: () => void;
  onClearDraftCoords: () => void;
  onExpirePin: (pinId: string) => void;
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
  pinsSheetOpen,
  draftCoords,
  selfCoords,
  nowMs,
  serverOffsetMs,
  onTogglePlacementMode,
  onClosePinsSheet,
  onClearDraftCoords,
  onExpirePin,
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
        `Maximum ${MAX_ACTIVE_GUIDE_PINS} active pins reached. Clear one first.`
      );
      return;
    }

    if (!draftCoords) {
      setValidationError("Tap anywhere on the map to pick a pin spot first.");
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

  const isSending = sendState.phase === "SENDING";

  // Show composer overlay when placing a pin, OR active pins sheet when opened, OR failed/sent banner.
  const showComposer = canManagePins && pinPlacementMode;
  const showPinsList = pinsSheetOpen && activePins.length > 0;
  const showStatusToast = sendState.phase !== "IDLE";

  if (!showComposer && !showPinsList && !showStatusToast) {
    return null;
  }

  return (
    <section
      aria-label="Guide Me pins"
      className="space-y-2 rounded-2xl border border-indigo-500/50 bg-slate-950/92 p-3 shadow-2xl backdrop-blur-xs"
    >
      {/* Send status & idempotent Retry bar */}
      {sendState.phase === "SENDING" ? (
        <div className="rounded-lg border border-sky-700/60 bg-sky-950/60 px-3 py-1.5 text-xs text-sky-200">
          Dropping pin <strong>{sendState.attempt.label}</strong>...
        </div>
      ) : sendState.phase === "SENT" ? (
        <div className="rounded-lg border border-emerald-700/60 bg-emerald-950/60 px-3 py-1.5 text-xs text-emerald-200">
          Pin <strong>{sendState.label}</strong> dropped on map (30 min).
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
              className="min-h-[32px] rounded-md bg-red-600 px-3 font-semibold text-white hover:bg-red-500"
            >
              Retry
            </button>
            <button
              type="button"
              onClick={() => setSendState({ phase: "IDLE" })}
              className="min-h-[32px] rounded-md border border-red-400/40 px-2 text-red-200 hover:bg-red-900/60"
            >
              Dismiss
            </button>
          </div>
        </div>
      ) : null}

      {/* Pin Drop Composer */}
      {showComposer ? (
        <form onSubmit={handleSubmit} className="space-y-2.5">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className={draftCoords ? "font-medium text-emerald-300" : "text-indigo-200"}>
              {draftCoords
                ? "Spot picked — add a short label"
                : "Tap anywhere on the map to place a pin"}
            </span>
            <div className="flex items-center gap-2">
              <span className="font-mono text-[11px] text-slate-400">
                {label.length}/{MAX_GUIDE_PIN_LABEL_LENGTH}
              </span>
              <button
                type="button"
                onClick={() => {
                  onClearDraftCoords();
                  onTogglePlacementMode(false);
                }}
                className="rounded-md border border-slate-700 px-2 py-0.5 text-[11px] text-slate-300 hover:bg-slate-800"
              >
                Cancel
              </button>
            </div>
          </div>

          {/* 1-tap quick directional presets */}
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
              placeholder="e.g. Turn left at gate"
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

      {/* Active Guide Pins List (when expanded) */}
      {showPinsList ? (
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-indigo-200">
              Guide Pins ({activePins.length} / {MAX_ACTIVE_GUIDE_PINS})
            </span>
            <button
              type="button"
              onClick={onClosePinsSheet}
              className="rounded-md border border-slate-700 px-2 py-0.5 text-[11px] text-slate-300 hover:bg-slate-800"
            >
              Hide
            </button>
          </div>
          <div className="space-y-1.5">
            {activePins.map((pin, index) => {
              const remaining = formatPinRemainingTime(pin.expiresAt, nowMs, serverOffsetMs);
              const directDist = selfCoords
                ? formatDirectDistance(
                    haversineMeters(selfCoords.lat, selfCoords.lng, pin.lat, pin.lng)
                  )
                : null;
              return (
                <div
                  key={pin.id}
                  className="flex items-center justify-between gap-2 rounded-xl border border-indigo-500/35 bg-indigo-950/35 px-3 py-2 text-xs"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-indigo-500 font-mono text-[11px] font-bold text-white">
                      {index + 1}
                    </span>
                    <div className="min-w-0">
                      <div className="truncate font-semibold text-slate-50">{pin.label}</div>
                      <div className="text-[11px] text-slate-400">
                        {remaining}
                        {directDist ? ` · ${directDist}` : ""}
                      </div>
                    </div>
                  </div>
                  {canManagePins ? (
                    <button
                      type="button"
                      onClick={() => onExpirePin(pin.id)}
                      className="min-h-[34px] shrink-0 rounded-lg border border-slate-700 bg-slate-900 px-2.5 text-[11px] font-medium text-slate-200 hover:bg-slate-800"
                    >
                      Clear
                    </button>
                  ) : null}
                </div>
              );
            })}
          </div>
        </div>
      ) : null}
    </section>
  );
}
