import {
  ParticipantRoleSchema,
  ShortCodeSchema,
  type ParticipantRole,
} from "@rastalive/contracts";
import { z } from "zod";

export const PENDING_INVITE_STORAGE_KEY = "rl:pending-invite";
const ROOM_SESSION_PREFIX = "rl:room:";
const CREATOR_INVITE_PREFIX = "rl:creator-invite:";

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  readonly length?: number;
  key?(index: number): string | null;
}

export type PendingInvite =
  | { kind: "token"; value: string }
  | { kind: "code"; value: string };

const PendingInviteSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("token"), value: z.string().min(20).max(256) }),
  z.object({ kind: z.literal("code"), value: ShortCodeSchema }),
]);

const RoomSessionRecordSchema = z.object({
  roomId: z.string().uuid(),
  participantId: z.string().uuid(),
  sessionToken: z.string().min(1),
  role: ParticipantRoleSchema,
  title: z.string().max(120).optional(),
  inviteUrl: z.string().url().optional(),
  shortCode: z.string().length(6).nullable().optional(),
  lastSequence: z.number().int().nonnegative().default(0),
  expiresAt: z.string().datetime(),
});

export type RoomSessionRecord = z.infer<typeof RoomSessionRecordSchema>;

const CreatorInviteCacheSchema = z.object({
  inviteUrl: z.string().url(),
  shortCode: z.string().length(6).nullable(),
});

export type CreatorInviteCache = z.infer<typeof CreatorInviteCacheSchema>;

function getDefaultLocalStorage(): StorageLike | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function getDefaultSessionStorage(): StorageLike | null {
  if (typeof window === "undefined") return null;
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

/**
 * Normalizes a 6-char short code input (trim + uppercase).
 */
export function normalizeShortCodeInput(raw: string): string {
  return raw.trim().toUpperCase();
}

/**
 * Parses `#t=<token>` or `#c=<shortCode>` strictly from a URL hash fragment.
 * Never reads query parameters (ADR-015 / CLIENT_SPEC.md §1).
 */
export function parseInviteFragment(hash: string): PendingInvite | null {
  if (!hash || !hash.startsWith("#")) {
    return null;
  }
  const params = new URLSearchParams(hash.slice(1));
  const rawToken = params.get("t");
  if (rawToken) {
    const trimmed = rawToken.trim();
    if (trimmed.length >= 20 && trimmed.length <= 256) {
      return { kind: "token", value: trimmed };
    }
    return null;
  }

  const rawCode = params.get("c");
  if (rawCode) {
    const parsedCode = ShortCodeSchema.safeParse(rawCode);
    if (parsedCode.success) {
      return { kind: "code", value: parsedCode.data };
    }
    return null;
  }

  return null;
}

export function savePendingInvite(
  invite: PendingInvite,
  storage: StorageLike | null = getDefaultSessionStorage()
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(PENDING_INVITE_STORAGE_KEY, JSON.stringify(invite));
    return true;
  } catch {
    return false;
  }
}

export function readPendingInvite(
  storage: StorageLike | null = getDefaultSessionStorage()
): PendingInvite | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(PENDING_INVITE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = PendingInviteSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function clearPendingInvite(
  storage: StorageLike | null = getDefaultSessionStorage()
): void {
  if (!storage) return;
  try {
    storage.removeItem(PENDING_INVITE_STORAGE_KEY);
  } catch {
    // Ignore private-browsing storage errors.
  }
}

export function roomSessionStorageKey(roomId: string): string {
  return `${ROOM_SESSION_PREFIX}${roomId}`;
}

export function saveRoomSession(
  record: RoomSessionRecord,
  storage: StorageLike | null = getDefaultLocalStorage()
): boolean {
  if (!storage) return false;
  try {
    const validated = RoomSessionRecordSchema.parse(record);
    storage.setItem(roomSessionStorageKey(validated.roomId), JSON.stringify(validated));
    return true;
  } catch {
    return false;
  }
}

export function readRoomSession(
  roomId: string,
  storage: StorageLike | null = getDefaultLocalStorage()
): RoomSessionRecord | null {
  if (!storage || !roomId) return null;
  try {
    const raw = storage.getItem(roomSessionStorageKey(roomId));
    if (!raw) return null;
    const parsed = RoomSessionRecordSchema.safeParse(JSON.parse(raw));
    if (!parsed.success || parsed.data.roomId !== roomId) {
      return null;
    }
    return parsed.data;
  } catch {
    return null;
  }
}

export function updateRoomSessionSequence(
  roomId: string,
  lastSequence: number,
  storage: StorageLike | null = getDefaultLocalStorage()
): void {
  if (!Number.isInteger(lastSequence) || lastSequence < 0) return;
  const existing = readRoomSession(roomId, storage);
  if (!existing || lastSequence <= existing.lastSequence) return;
  saveRoomSession({ ...existing, lastSequence }, storage);
}

export function clearRoomSession(
  roomId: string,
  storage: StorageLike | null = getDefaultLocalStorage()
): void {
  if (!storage || !roomId) return;
  try {
    storage.removeItem(roomSessionStorageKey(roomId));
  } catch {
    // Ignore storage errors.
  }
}

export function saveCreatorInviteCache(
  roomId: string,
  cache: CreatorInviteCache,
  storage: StorageLike | null = getDefaultSessionStorage()
): void {
  if (!storage || !roomId) return;
  try {
    const validated = CreatorInviteCacheSchema.parse(cache);
    storage.setItem(`${CREATOR_INVITE_PREFIX}${roomId}`, JSON.stringify(validated));
  } catch {
    // Ignore private-browsing storage errors.
  }
}

export function readCreatorInviteCache(
  roomId: string,
  storage: StorageLike | null = getDefaultSessionStorage()
): CreatorInviteCache | null {
  if (!storage || !roomId) return null;
  try {
    const raw = storage.getItem(`${CREATOR_INVITE_PREFIX}${roomId}`);
    if (!raw) return null;
    const parsed = CreatorInviteCacheSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function clearCreatorInviteCache(
  roomId: string,
  storage: StorageLike | null = getDefaultSessionStorage()
): void {
  if (!storage || !roomId) return;
  try {
    storage.removeItem(`${CREATOR_INVITE_PREFIX}${roomId}`);
  } catch {
    // Ignore storage errors.
  }
}

/**
 * Updates both the persisted room session and sessionStorage creator cache immediately
 * when an invite is rotated (manually or upon removing a participant — CLIENT_SPEC.md §2).
 */
export function updateCreatorInviteSession(
  roomId: string,
  rotated: { inviteUrl: string; shortCode: string | null },
  localStore: StorageLike | null = getDefaultLocalStorage(),
  sessionStore: StorageLike | null = getDefaultSessionStorage()
): void {
  if (!roomId) return;
  saveCreatorInviteCache(roomId, rotated, sessionStore);
  const existing = readRoomSession(roomId, localStore);
  if (existing) {
    saveRoomSession(
      {
        ...existing,
        inviteUrl: rotated.inviteUrl,
        shortCode: rotated.shortCode,
      },
      localStore
    );
  }
}

/**
 * Atomically clears all localStorage & sessionStorage records for an ended/killed room.
 */
export function cleanupRoomClientState(
  roomId: string,
  localStore: StorageLike | null = getDefaultLocalStorage(),
  sessionStore: StorageLike | null = getDefaultSessionStorage()
): void {
  if (!roomId) return;
  clearRoomSession(roomId, localStore);
  clearCreatorInviteCache(roomId, sessionStore);
  if (sessionStore) {
    try {
      sessionStore.removeItem(`rl:seq:${roomId}`);
    } catch {
      // Ignore private-browsing storage errors.
    }
  }
}

export function canRoleShareLocation(role: ParticipantRole): boolean {
  return role === "CREATOR" || role === "TRAVELER";
}

/**
 * Updates non-secret room display metadata (title, shortCode, expiresAt) in an existing
 * saved localStorage session so Home's "Return to active trip" card stays fresh.
 */
export function updateRoomSessionMetadata(
  roomId: string,
  patch: { title?: string; shortCode?: string | null; expiresAt?: string },
  storage: StorageLike | null = getDefaultLocalStorage()
): void {
  const existing = readRoomSession(roomId, storage);
  if (!existing) return;
  saveRoomSession(
    {
      ...existing,
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.shortCode !== undefined ? { shortCode: patch.shortCode } : {}),
      ...(patch.expiresAt !== undefined ? { expiresAt: patch.expiresAt } : {}),
    },
    storage
  );
}

/**
 * Scans localStorage (`rl:room:*`) for unexpired saved trip sessions.
 * Automatically prunes corrupted or expired records via cleanupRoomClientState().
 */
export function listActiveRoomSessions(
  nowMs: number = Date.now(),
  localStore: StorageLike | null = getDefaultLocalStorage(),
  sessionStore: StorageLike | null = getDefaultSessionStorage()
): RoomSessionRecord[] {
  if (!localStore || typeof localStore.length !== "number" || typeof localStore.key !== "function") {
    return [];
  }

  const roomKeys: string[] = [];
  try {
    for (let i = 0; i < localStore.length; i += 1) {
      const k = localStore.key(i);
      if (k && k.startsWith(ROOM_SESSION_PREFIX)) {
        roomKeys.push(k);
      }
    }
  } catch {
    return [];
  }

  const active: RoomSessionRecord[] = [];
  for (const key of roomKeys) {
    const roomIdFromKey = key.slice(ROOM_SESSION_PREFIX.length);
    const record = readRoomSession(roomIdFromKey, localStore);
    if (!record) {
      cleanupRoomClientState(roomIdFromKey, localStore, sessionStore);
      continue;
    }
    const expiresMs = Date.parse(record.expiresAt);
    if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) {
      cleanupRoomClientState(record.roomId, localStore, sessionStore);
      continue;
    }
    active.push(record);
  }

  return active.sort((a, b) => Date.parse(b.expiresAt) - Date.parse(a.expiresAt));
}

/**
 * Detects whether an incoming /join invite corresponds to a room the browser already has an
 * active saved session for — preventing duplicate participant rows without leaking roomId in preview.
 */
export function findMatchingActiveRoomSession(
  sessions: readonly RoomSessionRecord[],
  pendingInvite: PendingInvite | null,
  preview: { title: string; expiresAt: string } | null
): RoomSessionRecord | null {
  if (sessions.length === 0) return null;

  if (pendingInvite?.kind === "code") {
    const normalized = normalizeShortCodeInput(pendingInvite.value);
    const byCode = sessions.find(
      (s) => typeof s.shortCode === "string" && normalizeShortCodeInput(s.shortCode) === normalized
    );
    if (byCode) return byCode;
  }

  if (pendingInvite?.kind === "token") {
    const byToken = sessions.find((s) => {
      if (!s.inviteUrl) return false;
      try {
        const parsed = new URL(s.inviteUrl);
        const frag = parseInviteFragment(parsed.hash);
        return frag?.kind === "token" && frag.value === pendingInvite.value;
      } catch {
        return false;
      }
    });
    if (byToken) return byToken;
  }

  if (preview) {
    const previewExpiresMs = Date.parse(preview.expiresAt);
    const byTitleAndExpiry = sessions.find((s) => {
      const sameExpiry =
        Number.isFinite(previewExpiresMs) && Date.parse(s.expiresAt) === previewExpiresMs;
      if (!sameExpiry) return false;
      if (s.title) {
        return s.title === preview.title;
      }
      return true;
    });
    if (byTitleAndExpiry) return byTitleAndExpiry;
  }

  return null;
}
