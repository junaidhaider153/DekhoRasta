"use client";

import type { SafetyAlertDto } from "@rastalive/contracts";
import {
  formatAlertRelativeAge,
  formatAlertTypeLabel,
} from "@/lib/guardianHelpers";

export interface GuardianAlertStackProps {
  alerts: SafetyAlertDto[];
  nowMs: number;
  serverOffsetMs: number;
  busyAlertId: string | null;
  onAcknowledge: (alertId: string, action: "ACKNOWLEDGE" | "DISMISS") => Promise<void>;
}

export function GuardianAlertStack({
  alerts,
  nowMs,
  serverOffsetMs,
  busyAlertId,
  onAcknowledge,
}: GuardianAlertStackProps) {
  if (alerts.length === 0) return null;

  return (
    <div className="space-y-1.5" aria-label="Safe Trip advisory alerts">
      {alerts.map((alert) => {
        const isAcknowledged = alert.status === "ACKNOWLEDGED";
        const isBusy = busyAlertId === alert.id;
        const isUrgent = alert.alertType === "MANUAL_EMERGENCY";
        const relAge = formatAlertRelativeAge(alert.createdAt, nowMs, serverOffsetMs);

        return (
          <div
            key={alert.id}
            role="status"
            className={`rounded-2xl border px-3.5 py-2.5 text-xs shadow-xl backdrop-blur-xs ${
              isUrgent
                ? "border-red-500/70 bg-red-950/95 text-red-50"
                : isAcknowledged
                  ? "border-slate-700 bg-slate-950/92 text-slate-200"
                  : "border-amber-500/60 bg-amber-950/95 text-amber-50"
            }`}
          >
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-bold">{formatAlertTypeLabel(alert.alertType)}</span>
                  <span className="text-[11px] opacity-75">· {relAge}</span>
                  {isAcknowledged ? (
                    <span className="rounded-full bg-emerald-950 px-2 py-0.5 text-[10px] font-semibold text-emerald-300 ring-1 ring-emerald-500/40">
                      Acknowledged
                    </span>
                  ) : (
                    <span className="rounded-full bg-amber-900/70 px-2 py-0.5 text-[10px] font-semibold text-amber-100">
                      Advisory
                    </span>
                  )}
                </div>
                <p className="mt-1 leading-relaxed opacity-95">{alert.advisoryMessage}</p>
              </div>
            </div>

            <div className="mt-2.5 flex items-center gap-2">
              {!isAcknowledged ? (
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => void onAcknowledge(alert.id, "ACKNOWLEDGE")}
                  className="min-h-[38px] flex-1 rounded-xl bg-amber-400 px-3 text-xs font-bold text-slate-950 hover:bg-amber-300 disabled:opacity-50"
                >
                  {isBusy ? "Saving..." : "Acknowledge"}
                </button>
              ) : null}
              <button
                type="button"
                disabled={isBusy}
                onClick={() => void onAcknowledge(alert.id, "DISMISS")}
                className="min-h-[38px] rounded-xl border border-slate-600/80 bg-slate-900/70 px-3 text-xs font-semibold text-slate-200 hover:bg-slate-800 disabled:opacity-50"
              >
                Dismiss
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}
