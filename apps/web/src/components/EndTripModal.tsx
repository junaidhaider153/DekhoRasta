"use client";

import { useState } from "react";

export interface EndTripModalProps {
  open: boolean;
  onClose: () => void;
  title: string;
  submitting: boolean;
  error: string | null;
  onConfirmAction: (action: "COMPLETE" | "KILL") => Promise<void>;
}

export function EndTripModal({
  open,
  onClose,
  title,
  submitting,
  error,
  onConfirmAction,
}: EndTripModalProps) {
  const [confirmKillStep, setConfirmKillStep] = useState(false);

  if (!open) return null;

  function handleClose() {
    if (submitting) return;
    setConfirmKillStep(false);
    onClose();
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="End or Kill Trip Room"
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/85 p-4 backdrop-blur-xs"
    >
      <div className="w-full max-w-md rounded-2xl border border-slate-700 bg-slate-900 p-5 shadow-2xl">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-lg font-bold text-slate-50">End Trip Room</h2>
            <p className="mt-0.5 text-xs text-slate-400">{title}</p>
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={handleClose}
            className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-300 hover:bg-slate-800 disabled:opacity-50"
          >
            Cancel
          </button>
        </div>

        <div className="mt-4 space-y-3">
          {/* Standard arrival completion */}
          <div className="rounded-xl border border-slate-800 bg-slate-950/80 p-3.5">
            <div className="text-sm font-semibold text-slate-100">Complete Trip</div>
            <p className="mt-1 text-xs text-slate-400">
              End this convoy normally upon arrival. Clears active live locations, expires invite
              links, and disconnects everyone.
            </p>
            <button
              type="button"
              disabled={submitting}
              onClick={() => void onConfirmAction("COMPLETE")}
              className="mt-3 min-h-[48px] w-full rounded-xl bg-slate-100 px-4 text-sm font-semibold text-slate-950 transition hover:bg-white disabled:cursor-not-allowed disabled:opacity-50"
            >
              {submitting ? "Ending trip..." : "Complete Trip"}
            </button>
          </div>

          {/* Emergency Kill Room (2-step explicit confirmation) */}
          <div className="rounded-xl border border-red-800/70 bg-red-950/35 p-3.5">
            <div className="text-sm font-bold text-red-200">Kill Room Immediately</div>
            <p className="mt-1 text-xs leading-relaxed text-red-100/90">
              Kill Room <strong>immediately erases all live location data and Road Flares</strong>{" "}
              from the active database, revokes every invite link and 6-character code, and
              disconnects all participants right now.
            </p>

            {!confirmKillStep ? (
              <button
                type="button"
                disabled={submitting}
                onClick={() => setConfirmKillStep(true)}
                className="mt-3 min-h-[48px] w-full rounded-xl border border-red-500/70 bg-red-950 px-4 text-sm font-semibold text-red-100 transition hover:bg-red-900 disabled:opacity-50"
              >
                Kill Room...
              </button>
            ) : (
              <div className="mt-3 space-y-2">
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => void onConfirmAction("KILL")}
                  className="min-h-[52px] w-full rounded-xl bg-red-600 px-4 text-sm font-bold text-white shadow transition hover:bg-red-500 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {submitting ? "Killing room & erasing locations..." : "Confirm Kill Room Now"}
                </button>
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => setConfirmKillStep(false)}
                  className="min-h-[40px] w-full rounded-lg border border-slate-700 text-xs font-medium text-slate-300 hover:bg-slate-800"
                >
                  Back
                </button>
              </div>
            )}
          </div>

          {error ? (
            <div
              role="alert"
              className="rounded-lg border border-red-800 bg-red-950/80 px-3 py-2 text-xs text-red-200"
            >
              {error}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
