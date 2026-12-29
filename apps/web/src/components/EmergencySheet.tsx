"use client";

import { useCallback, useState } from "react";
import type { ParticipantDto } from "@rastalive/contracts";
import {
  EMERGENCY_HELPLINES,
  EMERGENCY_NON_DISPATCH_DISCLAIMER,
  formatEmergencyGpsCopyText,
} from "@/lib/guardianHelpers";

export interface EmergencySheetProps {
  open: boolean;
  onClose: () => void;
  traveler: Pick<ParticipantDto, "displayName" | "location"> | null;
}

export function EmergencySheet({ open, onClose, traveler }: EmergencySheetProps) {
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);

  const gpsInfo = formatEmergencyGpsCopyText(traveler);

  const handleCopyGps = useCallback(async () => {
    setCopyError(null);
    try {
      await navigator.clipboard.writeText(gpsInfo.copyText);
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    } catch {
      setCopyError("Could not copy automatically. Read the coordinates shown above.");
    }
  }, [gpsInfo.copyText]);

  if (!open) return null;

  const capturedClock =
    traveler?.location && Number.isFinite(Date.parse(traveler.location.capturedAt))
      ? new Date(traveler.location.capturedAt).toLocaleTimeString([], {
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
        })
      : null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Emergency Help"
      className="fixed inset-0 z-50 flex items-end justify-center bg-slate-950/80 p-3 backdrop-blur-xs sm:items-center"
    >
      <div className="w-full max-w-md rounded-2xl border border-red-800/70 bg-slate-900 p-5 shadow-2xl">
        <div className="flex items-start justify-between gap-3">
          <div>
            <div className="text-xs font-semibold uppercase tracking-wider text-red-400">
              Safe Trip · Emergency Helper
            </div>
            <h2 className="mt-0.5 text-lg font-bold text-slate-50">Emergency Help</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="min-h-[40px] rounded-xl border border-slate-700 px-3 text-xs font-medium text-slate-300 hover:bg-slate-800"
          >
            Close
          </button>
        </div>

        {/* Explicit, prominent non-dispatch disclaimer (ADR-010) */}
        <div
          role="note"
          className="mt-3 rounded-xl border border-amber-500/50 bg-amber-950/50 p-3 text-xs leading-relaxed text-amber-100"
        >
          <strong className="text-amber-200">Important:</strong>{" "}
          {EMERGENCY_NON_DISPATCH_DISCLAIMER}
        </div>

        {/* 1-tap Pakistan Emergency Helplines */}
        <div className="mt-4 space-y-2">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            Call Local Emergency Services
          </div>
          {EMERGENCY_HELPLINES.map((line) => (
            <a
              key={line.id}
              href={line.href}
              className="flex min-h-[54px] items-center justify-between gap-3 rounded-xl border border-red-500/50 bg-red-950/60 px-4 py-2.5 text-slate-50 transition hover:bg-red-900/70"
            >
              <div>
                <div className="text-sm font-bold text-red-100">{line.label}</div>
                <div className="text-[11px] text-red-200/80">{line.sublabel}</div>
              </div>
              <span className="rounded-lg bg-red-600 px-3 py-1.5 font-mono text-sm font-bold text-white">
                Call {line.number}
              </span>
            </a>
          ))}
        </div>

        {/* 1-tap Copy GPS Coordinates */}
        <div className="mt-4 rounded-xl border border-slate-800 bg-slate-950/90 p-3.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
              Latest Known GPS
            </span>
            {capturedClock ? (
              <span className="text-[11px] text-slate-400">Updated {capturedClock}</span>
            ) : null}
          </div>
          <p className="mt-1.5 font-mono text-xs text-slate-200">{gpsInfo.summaryLine}</p>
          <button
            type="button"
            onClick={() => void handleCopyGps()}
            className="mt-3 min-h-[48px] w-full rounded-xl bg-slate-100 px-4 text-sm font-semibold text-slate-950 transition hover:bg-white"
          >
            {copied ? "GPS Copied!" : "Copy GPS"}
          </button>
          {copyError ? <p className="mt-1.5 text-xs text-amber-300">{copyError}</p> : null}
        </div>
      </div>
    </div>
  );
}
