"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { FlareType } from "@rastalive/contracts";
import {
  EMERGENCY_HOLD_DURATION_MS,
  FLARE_LIST,
  createHoldController,
  createPendingFlareAttempt,
  getFlareMeta,
  sendDurableFlare,
  type FlareAckSocketLike,
  type PendingFlareAttempt,
} from "@/lib/flareHelpers";

export interface FlareBarProps {
  socket: FlareAckSocketLike | null;
  coords: { lat: number; lng: number } | null;
  onUserGesture?: () => void;
  onRequestShareLocation?: () => void;
}

type SendUiState =
  | { phase: "IDLE" }
  | { phase: "SENDING"; attempt: PendingFlareAttempt }
  | { phase: "SENT"; flareType: FlareType }
  | { phase: "FAILED"; attempt: PendingFlareAttempt; error: string };

export function FlareBar({
  socket,
  coords,
  onUserGesture,
  onRequestShareLocation,
}: FlareBarProps) {
  const [sendState, setSendState] = useState<SendUiState>({ phase: "IDLE" });
  const [holdingEmergency, setHoldingEmergency] = useState(false);
  const [gpsPromptHighlighted, setGpsPromptHighlighted] = useState(false);

  const coordsRef = useRef(coords);
  coordsRef.current = coords;
  const socketRef = useRef(socket);
  socketRef.current = socket;

  const sentClearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const dispatchAttempt = useCallback(async (attempt: PendingFlareAttempt) => {
    if (sentClearTimerRef.current) {
      clearTimeout(sentClearTimerRef.current);
      sentClearTimerRef.current = null;
    }

    setSendState({ phase: "SENDING", attempt });
    const result = await sendDurableFlare(socketRef.current, attempt);

    if (result.ok) {
      setSendState({ phase: "SENT", flareType: attempt.flareType });
      sentClearTimerRef.current = setTimeout(() => {
        setSendState({ phase: "IDLE" });
      }, 2_500);
    } else {
      // Preserve exact same idempotencyKey in FAILED state for deduplicated Retry.
      setSendState({ phase: "FAILED", attempt, error: result.error });
    }
  }, []);

  const triggerFlare = useCallback(
    (flareType: FlareType) => {
      onUserGesture?.();
      const loc = coordsRef.current;
      if (!loc) return;
      const attempt = createPendingFlareAttempt({
        flareType,
        lat: loc.lat,
        lng: loc.lng,
      });
      void dispatchAttempt(attempt);
    },
    [dispatchAttempt, onUserGesture]
  );

  const holdControllerRef = useRef<ReturnType<typeof createHoldController> | null>(null);
  if (!holdControllerRef.current) {
    holdControllerRef.current = createHoldController(() => {
      setHoldingEmergency(false);
      triggerFlare("EMERGENCY");
    }, EMERGENCY_HOLD_DURATION_MS);
  }

  // Keep hold callback fresh on unmount/re-render cleanup.
  useEffect(() => {
    holdControllerRef.current = createHoldController(() => {
      setHoldingEmergency(false);
      triggerFlare("EMERGENCY");
    }, EMERGENCY_HOLD_DURATION_MS);
    return () => {
      holdControllerRef.current?.cancel();
      if (sentClearTimerRef.current) {
        clearTimeout(sentClearTimerRef.current);
      }
    };
  }, [triggerFlare]);

  const handleEmergencyHoldStart = useCallback(() => {
    if (sendState.phase === "SENDING") return;
    if (!coordsRef.current) {
      setGpsPromptHighlighted(true);
      return;
    }
    onUserGesture?.();
    setHoldingEmergency(true);
    holdControllerRef.current?.start();
  }, [onUserGesture, sendState.phase]);

  const handleEmergencyHoldCancel = useCallback(() => {
    setHoldingEmergency(false);
    holdControllerRef.current?.cancel();
  }, []);

  const disabledNoGps = !coords;
  const isSending = sendState.phase === "SENDING";

  useEffect(() => {
    if (coords) {
      setGpsPromptHighlighted(false);
    }
  }, [coords]);

  return (
    <div className="space-y-2">
      {/* Status / Retry feedback bar */}
      {sendState.phase === "SENDING" ? (
        <div className="flex items-center justify-between rounded-lg border border-sky-700/60 bg-sky-950/60 px-3 py-1.5 text-xs text-sky-200">
          <span>
            Sending <strong>{getFlareMeta(sendState.attempt.flareType).label}</strong> flare...
          </span>
        </div>
      ) : sendState.phase === "SENT" ? (
        <div className="rounded-lg border border-emerald-700/60 bg-emerald-950/60 px-3 py-1.5 text-xs text-emerald-200">
          {getFlareMeta(sendState.flareType).icon} <strong>{getFlareMeta(sendState.flareType).label}</strong>{" "}
          sent to convoy.
        </div>
      ) : sendState.phase === "FAILED" ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-red-700/70 bg-red-950/80 px-3 py-2 text-xs text-red-100"
        >
          <span>
            <strong>Failed</strong> ({getFlareMeta(sendState.attempt.flareType).label}):{" "}
            {sendState.error}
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

      <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
        {FLARE_LIST.map((meta) => {
          if (meta.requiresHold) {
            return (
              <button
                key={meta.type}
                type="button"
                aria-disabled={disabledNoGps || isSending}
                disabled={isSending}
                onPointerDown={handleEmergencyHoldStart}
                onPointerUp={handleEmergencyHoldCancel}
                onPointerLeave={handleEmergencyHoldCancel}
                onPointerCancel={handleEmergencyHoldCancel}
                title={
                  disabledNoGps
                    ? "Share your location first to send a Road Flare"
                    : "Press and hold 1.2s to send an Emergency Road Flare"
                }
                className={`relative min-h-[44px] shrink-0 select-none overflow-hidden rounded-xl border px-3 text-xs font-bold transition ${
                  disabledNoGps
                    ? "cursor-not-allowed border-red-900/50 bg-red-950/40 text-red-200/55"
                    : holdingEmergency
                      ? "border-red-400 bg-red-600 text-white"
                      : "border-red-500/60 bg-red-950/80 text-red-100 hover:bg-red-900/80"
                } disabled:cursor-not-allowed disabled:opacity-45`}
              >
                <span className="relative z-10">
                  {meta.icon} {holdingEmergency ? "Keep holding..." : meta.shortLabel}
                </span>
              </button>
            );
          }

          return (
            <button
              key={meta.type}
              type="button"
              aria-disabled={disabledNoGps || isSending}
              disabled={isSending}
              onClick={() => {
                if (disabledNoGps) {
                  setGpsPromptHighlighted(true);
                  return;
                }
                triggerFlare(meta.type);
              }}
              className={`min-h-[44px] shrink-0 rounded-xl border px-3 text-xs font-semibold transition ${
                disabledNoGps
                  ? "cursor-not-allowed border-slate-800 bg-slate-950/50 text-slate-500"
                  : "border-slate-700 bg-slate-950 text-slate-100 hover:border-emerald-500/60 hover:bg-slate-800"
              } disabled:cursor-not-allowed disabled:opacity-45`}
            >
              {meta.icon} {meta.shortLabel}
            </button>
          );
        })}
      </div>

      {disabledNoGps ? (
        <div
          className={`flex flex-wrap items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-[11px] transition ${
            gpsPromptHighlighted
              ? "border border-amber-500/60 bg-amber-950/60 text-amber-100"
              : "text-slate-400"
          }`}
        >
          <span>Road Flares attach your map pin — tap Share My Location first to send a flare.</span>
          {onRequestShareLocation ? (
            <button
              type="button"
              onClick={onRequestShareLocation}
              className="shrink-0 rounded-md border border-emerald-500/50 bg-emerald-950/70 px-2.5 py-1 text-[11px] font-semibold text-emerald-200 hover:bg-emerald-900/70"
            >
              Enable GPS
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
