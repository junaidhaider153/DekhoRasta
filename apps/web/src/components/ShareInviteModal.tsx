"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import type { TripInviteSummaryDto, TripMode } from "@rastalive/contracts";
import QRCode from "qrcode";

export interface ShareInviteModalProps {
  open: boolean;
  onClose: () => void;
  title: string;
  mode?: TripMode;
  inviteUrl: string | null;
  shortCode: string | null;
  expiresAt: string;
  onRotateInvite?: () => Promise<void>;
  rotating?: boolean;
  rotateError?: string | null;
  guideInviteUrl?: string | null;
  onCreateGuideInvite?: () => Promise<void>;
  creatingGuideInvite?: boolean;
  guideInviteError?: string | null;
  // SAFE_TRIP individual guardian link management (T2.5)
  guardianInvites?: TripInviteSummaryDto[];
  loadingGuardianInvites?: boolean;
  latestGuardianInvite?: { label: string; inviteUrl: string } | null;
  onCreateGuardianInvite?: (label: string) => Promise<void>;
  creatingGuardianInvite?: boolean;
  guardianInviteError?: string | null;
  onRevokeGuardianInvite?: (inviteId: string) => Promise<void>;
  revokingGuardianInviteId?: string | null;
}

export function ShareInviteModal({
  open,
  onClose,
  title,
  mode = "CONVOY",
  inviteUrl,
  shortCode,
  expiresAt,
  onRotateInvite,
  rotating = false,
  rotateError = null,
  guideInviteUrl = null,
  onCreateGuideInvite,
  creatingGuideInvite = false,
  guideInviteError = null,
  guardianInvites = [],
  loadingGuardianInvites = false,
  latestGuardianInvite = null,
  onCreateGuardianInvite,
  creatingGuardianInvite = false,
  guardianInviteError = null,
  onRevokeGuardianInvite,
  revokingGuardianInviteId = null,
}: ShareInviteModalProps) {
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [copiedTarget, setCopiedTarget] = useState<"link" | "code" | "guide" | "guardian" | null>(
    null
  );
  const [guardianLabel, setGuardianLabel] = useState("");

  const activeQrTargetUrl =
    mode === "SAFE_TRIP" ? (latestGuardianInvite?.inviteUrl ?? null) : inviteUrl;

  useEffect(() => {
    if (!open || !activeQrTargetUrl) {
      setQrDataUrl(null);
      return;
    }

    let cancelled = false;
    void QRCode.toDataURL(activeQrTargetUrl, {
      width: 240,
      margin: 2,
      color: { dark: "#0f172a", light: "#ffffff" },
    })
      .then((url) => {
        if (!cancelled) setQrDataUrl(url);
      })
      .catch(() => {
        if (!cancelled) setQrDataUrl(null);
      });

    return () => {
      cancelled = true;
    };
  }, [open, activeQrTargetUrl]);

  const handleCopy = useCallback(
    async (text: string, target: "link" | "code" | "guide" | "guardian") => {
      try {
        await navigator.clipboard.writeText(text);
        setCopiedTarget(target);
        setTimeout(() => setCopiedTarget(null), 2500);
      } catch {
        // Ignore clipboard failures on restricted contexts.
      }
    },
    []
  );

  async function handleGuardianFormSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!onCreateGuardianInvite) return;
    const trimmed = guardianLabel.trim();
    if (!trimmed) return;
    await onCreateGuardianInvite(trimmed);
    setGuardianLabel("");
  }

  if (!open) return null;

  const formattedExpiry = Number.isFinite(Date.parse(expiresAt))
    ? new Date(expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : expiresAt;

  if (mode === "SAFE_TRIP") {
    return (
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Share trip invite"
        className="fixed inset-0 z-50 flex items-center justify-center overflow-y-auto bg-slate-950/80 p-4 backdrop-blur-xs"
      >
        <div className="my-auto max-h-[92dvh] w-full max-w-md overflow-y-auto rounded-2xl border border-slate-700 bg-slate-900 p-5 shadow-2xl">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h2 className="text-lg font-semibold text-slate-50">Private Guardian Links</h2>
              <p className="mt-0.5 text-xs text-slate-400">
                {title} · Single-use private links (no short codes) · Ends around {formattedExpiry}
              </p>
            </div>
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-300 hover:bg-slate-800"
            >
              Close
            </button>
          </div>

          <div className="mt-4 space-y-4">
            {onCreateGuardianInvite ? (
              <form
                onSubmit={(e) => void handleGuardianFormSubmit(e)}
                className="rounded-xl border border-slate-800 bg-slate-950 p-3.5"
              >
                <label className="block space-y-1.5">
                  <span className="text-xs font-medium text-slate-200">Guardian Name / Label</span>
                  <input
                    type="text"
                    required
                    maxLength={40}
                    value={guardianLabel}
                    onChange={(e) => setGuardianLabel(e.target.value)}
                    placeholder="e.g. Abbu, Ammi, Sister"
                    className="min-h-[44px] w-full rounded-xl border border-slate-700 bg-slate-900 px-3 text-sm text-slate-50 placeholder:text-slate-500 focus:border-emerald-500 focus:outline-none"
                  />
                </label>
                <button
                  type="submit"
                  disabled={creatingGuardianInvite || !guardianLabel.trim()}
                  className="mt-2.5 min-h-[46px] w-full rounded-xl bg-emerald-600 px-4 text-sm font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
                >
                  {creatingGuardianInvite ? "Creating Link..." : "Create Private Guardian Link"}
                </button>
                {guardianInviteError ? (
                  <p role="alert" className="mt-2 text-xs text-red-300">
                    {guardianInviteError}
                  </p>
                ) : null}
              </form>
            ) : null}

            {latestGuardianInvite ? (
              <div className="rounded-xl border border-emerald-500/40 bg-emerald-950/30 p-3.5">
                <div className="text-xs font-semibold text-emerald-200">
                  Private link for {latestGuardianInvite.label}
                </div>
                {qrDataUrl ? (
                  <div className="mt-2.5 flex justify-center">
                    <img
                      src={qrDataUrl}
                      alt={`QR code for guardian ${latestGuardianInvite.label}`}
                      width={180}
                      height={180}
                      className="rounded-lg bg-white p-1"
                    />
                  </div>
                ) : null}
                <p
                  data-testid="guardian-invite-url"
                  className="mt-2.5 truncate rounded bg-slate-950 px-2.5 py-2 font-mono text-[11px] text-emerald-100"
                >
                  {latestGuardianInvite.inviteUrl}
                </p>
                <button
                  type="button"
                  onClick={() => void handleCopy(latestGuardianInvite.inviteUrl, "guardian")}
                  className="mt-2.5 min-h-[44px] w-full rounded-xl bg-emerald-600 px-4 text-xs font-semibold text-white hover:bg-emerald-500"
                >
                  {copiedTarget === "guardian" ? "Guardian link copied!" : "Copy Guardian Link"}
                </button>
              </div>
            ) : null}

            <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-3.5">
              <div className="text-xs font-semibold text-slate-200">
                Issued Guardians ({guardianInvites.length})
              </div>
              {loadingGuardianInvites ? (
                <p className="mt-2 text-xs text-slate-400">Loading guardian links...</p>
              ) : guardianInvites.length === 0 ? (
                <p className="mt-2 text-xs text-slate-400">
                  No guardian links issued yet. Create one link per person so you can revoke any
                  guardian individually without affecting others.
                </p>
              ) : (
                <div className="mt-2.5 space-y-2">
                  {guardianInvites.map((inv) => {
                    const activeJoiner = inv.joinedParticipants.find((p) => p.status === "JOINED");
                    const isRevoked = inv.status === "REVOKED";
                    const statusLabel = isRevoked
                      ? "Revoked"
                      : activeJoiner
                        ? activeJoiner.isOnline
                          ? "Watching live"
                          : "Joined"
                        : inv.status === "EXPIRED"
                          ? "Expired"
                          : "Waiting to join";

                    return (
                      <div
                        key={inv.id}
                        className="flex items-center justify-between gap-2 rounded-xl border border-slate-800 bg-slate-900/80 px-3 py-2 text-xs"
                      >
                        <div className="min-w-0">
                          <div className="truncate font-semibold text-slate-100">
                            {inv.label ?? activeJoiner?.displayName ?? "Guardian"}
                          </div>
                          <div className="mt-0.5 text-[11px] text-slate-400">
                            {statusLabel}
                            {activeJoiner && activeJoiner.displayName !== inv.label
                              ? ` · ${activeJoiner.displayName}`
                              : ""}
                          </div>
                        </div>

                        {!isRevoked && onRevokeGuardianInvite ? (
                          <button
                            type="button"
                            disabled={revokingGuardianInviteId === inv.id}
                            onClick={() => void onRevokeGuardianInvite(inv.id)}
                            className="min-h-[36px] shrink-0 rounded-lg border border-red-500/50 bg-red-950/60 px-3 text-[11px] font-semibold text-red-200 hover:bg-red-900/70 disabled:opacity-50"
                          >
                            {revokingGuardianInviteId === inv.id ? "Revoking..." : "Revoke"}
                          </button>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <p className="text-[11px] text-slate-400">
              Each guardian receives a private single-use <code className="text-slate-300">#t=</code>{" "}
              link. Revoking one guardian immediately disconnects them without affecting anyone else.
            </p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Share trip invite"
      className="fixed inset-0 z-50 flex items-center justify-center overflow-y-auto bg-slate-950/80 p-4 backdrop-blur-xs"
    >
      <div className="my-auto max-h-[92dvh] w-full max-w-md overflow-y-auto rounded-2xl border border-slate-700 bg-slate-900 p-5 shadow-2xl">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold text-slate-50">Invite Convoy Members</h2>
            <p className="mt-0.5 text-xs text-slate-400">
              {title} · Temporary invite expires around {formattedExpiry}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-300 hover:bg-slate-800"
          >
            Close
          </button>
        </div>

        <div className="mt-4 space-y-4">
          {shortCode ? (
            <div className="rounded-xl border border-slate-800 bg-slate-950 p-3.5 text-center">
              <div className="text-[11px] font-medium uppercase tracking-wider text-slate-400">
                6-Character Join Code
              </div>
              <div className="mt-1 font-mono text-3xl font-bold tracking-[0.25em] text-emerald-400">
                {shortCode}
              </div>
              <button
                type="button"
                onClick={() => void handleCopy(shortCode, "code")}
                className="mt-3 min-h-[44px] w-full rounded-lg border border-emerald-500/40 bg-emerald-950/50 px-4 py-2 text-xs font-semibold text-emerald-200 hover:bg-emerald-900/50"
              >
                {copiedTarget === "code" ? "Code copied!" : "Copy 6-character code"}
              </button>
            </div>
          ) : null}

          {inviteUrl ? (
            <div className="rounded-xl border border-slate-800 bg-slate-950 p-3.5">
              <div className="text-center text-[11px] font-medium uppercase tracking-wider text-slate-400">
                Scan QR or Share Private Link
              </div>
              {qrDataUrl ? (
                <div className="mt-3 flex justify-center">
                  <img
                    src={qrDataUrl}
                    alt="QR code to join DekhoRasta trip"
                    width={200}
                    height={200}
                    className="rounded-lg bg-white p-1"
                  />
                </div>
              ) : null}
              <p className="mt-3 truncate rounded bg-slate-900 px-2.5 py-2 font-mono text-[11px] text-slate-300">
                {inviteUrl}
              </p>
              <button
                type="button"
                onClick={() => void handleCopy(inviteUrl, "link")}
                className="mt-2.5 min-h-[48px] w-full rounded-lg bg-emerald-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-emerald-500"
              >
                {copiedTarget === "link" ? "Invite link copied!" : "Copy invite link"}
              </button>
            </div>
          ) : (
            <div className="rounded-xl border border-amber-500/35 bg-amber-950/35 p-3.5 text-xs text-amber-100">
              <div className="font-semibold text-amber-200">Private link cleared from this tab</div>
              <p className="mt-1 leading-relaxed text-amber-100/90">
                For privacy, the one-time <code className="text-amber-200">#t=</code> invite URL is
                not stored in the database. Share the 6-character join code above, or tap{" "}
                <strong className="text-amber-50">Rotate Link &amp; Code</strong> below to mint a
                fresh private link and scannable QR code.
              </p>
            </div>
          )}

          {mode === "GUIDE_ME" && onCreateGuideInvite ? (
            <div className="rounded-xl border border-indigo-500/50 bg-indigo-950/35 p-3.5">
              <div className="flex items-start justify-between gap-2">
                <div className="text-xs text-indigo-100">
                  <div className="font-semibold text-indigo-200">
                    Co-Pilot Guide Invite (Private #t= Link)
                  </div>
                  <p className="mt-0.5 text-[11px] text-indigo-200/80">
                    Assigns the <strong>GUIDE</strong> role — can drop up to 3 directional turn
                    pins on the map (separate from traveler/viewer invites above).
                  </p>
                </div>
              </div>

              {guideInviteUrl ? (
                <div className="mt-2.5 space-y-2">
                  <p
                    data-testid="guide-invite-url"
                    className="truncate rounded bg-slate-950 px-2.5 py-2 font-mono text-[11px] text-indigo-200"
                  >
                    {guideInviteUrl}
                  </p>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() => void handleCopy(guideInviteUrl, "guide")}
                      className="min-h-[42px] flex-1 rounded-lg bg-indigo-600 px-3 text-xs font-semibold text-white hover:bg-indigo-500"
                    >
                      {copiedTarget === "guide" ? "Guide link copied!" : "Copy Guide Link"}
                    </button>
                    <button
                      type="button"
                      disabled={creatingGuideInvite}
                      onClick={() => void onCreateGuideInvite()}
                      className="min-h-[42px] shrink-0 rounded-lg border border-indigo-400/50 bg-indigo-950 px-3 text-xs font-semibold text-indigo-200 hover:bg-indigo-900 disabled:opacity-50"
                    >
                      {creatingGuideInvite ? "Rotating..." : "Rotate"}
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  disabled={creatingGuideInvite}
                  onClick={() => void onCreateGuideInvite()}
                  className="mt-3 min-h-[44px] w-full rounded-lg bg-indigo-600 px-4 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
                >
                  {creatingGuideInvite
                    ? "Generating Guide Link..."
                    : "Generate Co-Pilot Guide Link"}
                </button>
              )}

              {guideInviteError ? (
                <p role="alert" className="mt-2 text-xs text-red-300">
                  {guideInviteError}
                </p>
              ) : null}
            </div>
          ) : null}

          {onRotateInvite ? (
            <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-3">
              <div className="flex items-center justify-between gap-2">
                <div className="text-xs text-slate-300">
                  <div className="font-semibold text-slate-100">Rotate Link &amp; Code</div>
                  <p className="text-[11px] text-slate-400">
                    Immediately revokes the previous invite link and 6-character code.
                  </p>
                </div>
                <button
                  type="button"
                  disabled={rotating}
                  onClick={() => void onRotateInvite()}
                  className="min-h-[40px] shrink-0 rounded-lg border border-amber-500/50 bg-amber-950/60 px-3 text-xs font-semibold text-amber-200 hover:bg-amber-900/60 disabled:opacity-50"
                >
                  {rotating ? "Rotating..." : "Rotate"}
                </button>
              </div>
              {rotateError ? (
                <p role="alert" className="mt-2 text-xs text-red-300">
                  {rotateError}
                </p>
              ) : null}
            </div>
          ) : null}

          <p className="text-[11px] text-slate-400">
            Invite tokens stay in the URL fragment (<code className="text-slate-300">#t=</code>)
            and are never stored in browser history or server logs.
          </p>
        </div>
      </div>
    </div>
  );
}
