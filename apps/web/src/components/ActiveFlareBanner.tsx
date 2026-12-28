"use client";

import type { ParticipantRole, RoadFlareDto } from "@rastalive/contracts";
import {
  canResolveFlare,
  formatFlareRelativeAge,
  getFlareMeta,
} from "@/lib/flareHelpers";

export interface ActiveFlareBannerProps {
  flares: RoadFlareDto[];
  currentParticipantId: string;
  currentRole: ParticipantRole;
  nowMs: number;
  serverOffsetMs: number;
  onResolve: (flareId: string) => void;
}

export function ActiveFlareBanner({
  flares,
  currentParticipantId,
  currentRole,
  nowMs,
  serverOffsetMs,
  onResolve,
}: ActiveFlareBannerProps) {
  const primary = flares[0];
  if (!primary) return null;

  const meta = getFlareMeta(primary.flareType);
  const canResolve = canResolveFlare(primary, currentParticipantId, currentRole);
  const relativeAge = formatFlareRelativeAge(primary.createdAt, nowMs, serverOffsetMs);
  const extraCount = flares.length - 1;

  return (
    <div
      role="status"
      aria-live={meta.urgent ? "assertive" : "polite"}
      className={`flex flex-wrap items-center justify-between gap-2 border-b px-3 py-2 text-xs sm:px-4 ${
        meta.urgent
          ? "border-red-500/70 bg-red-950/95 text-red-50"
          : "border-amber-500/50 bg-amber-950/85 text-amber-50"
      }`}
    >
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-sm" aria-hidden="true">
            {meta.icon}
          </span>
          <span className="font-bold uppercase tracking-wide">{meta.label}</span>
          <span className="text-slate-200">by {primary.displayName}</span>
          <span className="text-[11px] opacity-80">· {relativeAge}</span>
          {extraCount > 0 ? (
            <span className="rounded-full bg-slate-950/60 px-2 py-0.5 text-[10px] font-semibold">
              +{extraCount} more active
            </span>
          ) : null}
        </div>
        {primary.note ? <p className="mt-0.5 text-xs opacity-90">{primary.note}</p> : null}
      </div>

      {canResolve ? (
        <button
          type="button"
          onClick={() => onResolve(primary.id)}
          className={`min-h-[36px] shrink-0 rounded-lg px-3 text-xs font-semibold transition ${
            meta.urgent
              ? "bg-red-600 text-white hover:bg-red-500"
              : "bg-amber-500 text-slate-950 hover:bg-amber-400"
          }`}
        >
          Resolve
        </button>
      ) : null}
    </div>
  );
}
