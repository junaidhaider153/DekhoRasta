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

export interface FlareSheetProps {
  open: boolean;
  onClose: () => void;
  socket: FlareAckSocketLike | null;
  coords: { lat: number; lng: number } | null;
  onUserGesture?: () => void;
}

type SendUiState =
  | { phase: "IDLE" }
  | { phase: "SENDING"; attempt: PendingFlareAttempt }
  | { phase: "SENT"; flareType: FlareType }
  | { phase: "FAILED"; attempt: PendingFlareAttempt; error: string };

const STANDARD_FLARES = FLARE_LIST.filter((m) => !m.requiresHold);
const EMERGENCY_FLARE = FLARE_LIST.find((m) => m.requiresHold);

export function FlareSheet({
  open,
  onClose,
  socket,
  coords,
  onUserGesture,
}: FlareSheetProps) {
  const [sendState, setSendState] = useState<SendUiState>({ phase: "IDLE" });
  const [holdingEmergency, setHoldingEmergency] = useState(false);

  const coordsRef = useRef(coords);
  coordsRef.current = coords;
  const socketRef = useRef(socket);
  socketRef.current = socket;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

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
        onCloseRef.current();
      }, 650);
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
    if (!coordsRef.current || sendState.phase === "SENDING") return;
    onUserGesture?.();
    setHoldingEmergency(true);
    holdControllerRef.current?.start();
  }, [onUserGesture, sendState.phase]);

  const handleEmergencyHoldCancel = useCallback(() => {
    setHoldingEmergency(false);
    holdControllerRef.current?.cancel();
  }, []);

  if (!open) return null;

  const isSending = sendState.phase === "SENDING";

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Send road alert"
      className="fixed inset-0 z-50 flex items-end justify-center bg-slate-950/70 p-3 backdrop-blur-xs sm:items-center"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isSending) {
          onClose();
        }
      }}
    >
      <div className="w-full max-w-md rounded-2xl border border-slate-700 bg-slate-900 p-4 shadow-2xl">
        <div className="mb-3 flex items-center justify-between">
          <div>
            <h2 className="text-base font-bold text-slate-50">Send Road Alert</h2>
            <p className="text-xs text-slate-400">Drops a 15-minute pin at your current spot</p>
          </div>
          <button
            type="button"
            disabled={isSending}
            onClick={onClose}
            className="min-h-[40px] rounded-xl border border-slate-700 px-3 text-xs font-medium text-slate-300 hover:bg-slate-800 disabled:opacity-50"
          >
            Close
          </button>
        </div>

        {/* Status / Idempotent Retry feedback */}
        {sendState.phase === "SENDING" ? (
          <div className="mb-3 rounded-xl border border-sky-700/60 bg-sky-950/60 px-3 py-2 text-xs text-sky-200">
            Sending <strong>{getFlareMeta(sendState.attempt.flareType).label}</strong>...
          </div>
        ) : sendState.phase === "SENT" ? (
          <div className="mb-3 rounded-xl border border-emerald-700/60 bg-emerald-950/60 px-3 py-2 text-xs text-emerald-200">
            {getFlareMeta(sendState.flareType).icon}{" "}
            <strong>{getFlareMeta(sendState.flareType).label}</strong> sent!
          </div>
        ) : sendState.phase === "FAILED" ? (
          <div
            role="alert"
            className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-red-700/70 bg-red-950/80 px-3 py-2 text-xs text-red-100"
          >
            <span>
              <strong>Failed</strong> ({getFlareMeta(sendState.attempt.flareType).label}):{" "}
              {sendState.error}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void dispatchAttempt(sendState.attempt)}
                className="min-h-[34px] rounded-lg bg-red-600 px-3 font-semibold text-white hover:bg-red-500"
              >
                Retry
              </button>
              <button
                type="button"
                onClick={() => setSendState({ phase: "IDLE" })}
                className="min-h-[34px] rounded-lg border border-red-400/40 px-2.5 text-red-200 hover:bg-red-900/60"
              >
                Dismiss
              </button>
            </div>
          </div>
        ) : null}

        {/* Large icon tile grid */}
        <div className="grid grid-cols-3 gap-2">
          {STANDARD_FLARES.map((meta) => (
            <button
              key={meta.type}
              type="button"
              disabled={!coords || isSending}
              onClick={() => triggerFlare(meta.type)}
              className="flex min-h-[72px] flex-col items-center justify-center gap-1 rounded-xl border border-slate-700 bg-slate-950/90 px-2 py-2.5 text-slate-100 transition hover:border-emerald-500/70 hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-45"
            >
              <span className="text-xl" aria-hidden="true">
                {meta.icon}
              </span>
              <span className="text-xs font-semibold">{meta.shortLabel}</span>
            </button>
          ))}
        </div>

        {/* Press-and-hold Emergency button */}
        {EMERGENCY_FLARE ? (
          <button
            type="button"
            disabled={!coords || isSending}
            onPointerDown={handleEmergencyHoldStart}
            onPointerUp={handleEmergencyHoldCancel}
            onPointerLeave={handleEmergencyHoldCancel}
            onPointerCancel={handleEmergencyHoldCancel}
            title="Press and hold 1.2s to alert everyone of an emergency"
            className={`mt-3 min-h-[52px] w-full select-none rounded-xl border px-4 text-sm font-bold transition ${
              holdingEmergency
                ? "border-red-400 bg-red-600 text-white"
                : "border-red-500/70 bg-red-950/85 text-red-100 hover:bg-red-900"
            } disabled:cursor-not-allowed disabled:opacity-45`}
          >
            {EMERGENCY_FLARE.icon}{" "}
            {holdingEmergency ? "Keep holding to send Emergency..." : "Hold for Emergency Alert"}
          </button>
        ) : null}
      </div>
    </div>
  );
}
