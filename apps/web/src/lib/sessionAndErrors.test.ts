import { describe, expect, it } from "vitest";
import { mapErrorToUiState, mapTerminalReasonToUiState } from "./apiClient";
import {
  canRoleShareLocation,
  cleanupRoomClientState,
  clearCreatorInviteCache,
  clearPendingInvite,
  clearRoomSession,
  findMatchingActiveRoomSession,
  listActiveRoomSessions,
  normalizeShortCodeInput,
  parseInviteFragment,
  readCreatorInviteCache,
  readPendingInvite,
  readRoomSession,
  saveCreatorInviteCache,
  savePendingInvite,
  saveRoomSession,
  updateCreatorInviteSession,
  updateRoomSessionMetadata,
  updateRoomSessionSequence,
  type RoomSessionRecord,
  type StorageLike,
} from "./sessionStorage";
import { isTerminalSocketError } from "./socketClient";

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    key: (index: number) => Array.from(map.keys())[index] ?? null,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

function createThrowingStorage(): StorageLike {
  return {
    getItem: () => {
      throw new Error("SecurityError: storage blocked");
    },
    setItem: () => {
      throw new Error("QuotaExceededError: storage blocked");
    },
    removeItem: () => {
      throw new Error("SecurityError: storage blocked");
    },
  };
}

describe("parseInviteFragment & short-code normalization", () => {
  it("parses #t=<token> and #c=<shortCode> strictly from hash fragments", () => {
    const validToken = "aBcDeFgHiJkLmNoPqRsTuVwXyZ012345";
    expect(parseInviteFragment(`#t=${validToken}`)).toEqual({
      kind: "token",
      value: validToken,
    });

    expect(parseInviteFragment("#c=k7m4p9")).toEqual({
      kind: "code",
      value: "K7M4P9",
    });

    expect(parseInviteFragment("#c=%20k7m4p9%20")).toEqual({
      kind: "code",
      value: "K7M4P9",
    });
  });

  it("rejects query strings, empty hashes, ambiguous short codes (0/O/1/I), and too-short tokens", () => {
    expect(parseInviteFragment("")).toBeNull();
    expect(parseInviteFragment("#")).toBeNull();
    expect(parseInviteFragment("?t=aBcDeFgHiJkLmNoPqRsTuVwXyZ012345")).toBeNull();
    expect(parseInviteFragment("?c=K7M4P9")).toBeNull();
    expect(parseInviteFragment("#t=short")).toBeNull();
    expect(parseInviteFragment("#c=000000")).toBeNull(); // 0 is disallowed
    expect(parseInviteFragment("#c=ABC12O")).toBeNull(); // 1 and O are disallowed
    expect(normalizeShortCodeInput("  ab23cd  ")).toBe("AB23CD");
  });
});

describe("Session & pending-invite storage helpers (including private-mode throw safety)", () => {
  const sampleSession: RoomSessionRecord = {
    roomId: "11111111-1111-4111-8111-111111111111",
    participantId: "22222222-2222-4222-8222-222222222222",
    sessionToken: "eyJhbGciOiJIUzI1NiJ9.payload.sig",
    role: "CREATOR",
    inviteUrl: "https://dekhorasta.vercel.app/join#t=aBcDeFgHiJkLmNoPqRsTuVwXyZ012345",
    shortCode: "K7M4P9",
    lastSequence: 0,
    expiresAt: "2026-12-29T12:00:00.000Z",
  };

  it("persists, reads, updates sequence, and clears room sessions & pending invites cleanly", () => {
    const local = createMemoryStorage();
    const session = createMemoryStorage();

    expect(savePendingInvite({ kind: "code", value: "K7M4P9" }, session)).toBe(true);
    expect(readPendingInvite(session)).toEqual({ kind: "code", value: "K7M4P9" });
    clearPendingInvite(session);
    expect(readPendingInvite(session)).toBeNull();

    expect(saveRoomSession(sampleSession, local)).toBe(true);
    expect(readRoomSession(sampleSession.roomId, local)).toEqual(sampleSession);
    expect(readRoomSession("99999999-9999-4999-8999-999999999999", local)).toBeNull();

    updateRoomSessionSequence(sampleSession.roomId, 5, local);
    expect(readRoomSession(sampleSession.roomId, local)?.lastSequence).toBe(5);
    // Out-of-order smaller sequence never overwrites larger sequence
    updateRoomSessionSequence(sampleSession.roomId, 2, local);
    expect(readRoomSession(sampleSession.roomId, local)?.lastSequence).toBe(5);

    clearRoomSession(sampleSession.roomId, local);
    expect(readRoomSession(sampleSession.roomId, local)).toBeNull();

    saveCreatorInviteCache(
      sampleSession.roomId,
      { inviteUrl: sampleSession.inviteUrl!, shortCode: "K7M4P9" },
      session
    );
    expect(readCreatorInviteCache(sampleSession.roomId, session)?.shortCode).toBe("K7M4P9");
    clearCreatorInviteCache(sampleSession.roomId, session);
    expect(readCreatorInviteCache(sampleSession.roomId, session)).toBeNull();
  });

  it("never throws when localStorage/sessionStorage fails in private browsing", () => {
    const broken = createThrowingStorage();
    expect(savePendingInvite({ kind: "code", value: "K7M4P9" }, broken)).toBe(false);
    expect(readPendingInvite(broken)).toBeNull();
    expect(() => clearPendingInvite(broken)).not.toThrow();

    expect(saveRoomSession(sampleSession, broken)).toBe(false);
    expect(readRoomSession(sampleSession.roomId, broken)).toBeNull();
    expect(() => updateRoomSessionSequence(sampleSession.roomId, 3, broken)).not.toThrow();
    expect(() => clearRoomSession(sampleSession.roomId, broken)).not.toThrow();
  });

  it("identifies roles allowed to share live GPS", () => {
    expect(canRoleShareLocation("CREATOR")).toBe(true);
    expect(canRoleShareLocation("TRAVELER")).toBe(true);
    expect(canRoleShareLocation("VIEWER")).toBe(false);
    expect(canRoleShareLocation("GUARDIAN")).toBe(false);
    expect(canRoleShareLocation("GUIDE")).toBe(false);
  });
});

describe("CLIENT_SPEC.md §7 error-state mapping & terminal socket errors", () => {
  it("maps terminal and recoverable API error codes cleanly", () => {
    expect(mapErrorToUiState("INVITE_INVALID").recoverable).toBe(false);
    expect(mapErrorToUiState("TRIP_ENDED").clearSession).toBe(true);
    expect(mapErrorToUiState("PARTICIPANT_REMOVED").clearSession).toBe(true);
    expect(mapErrorToUiState("UNAUTHORIZED").clearSession).toBe(true);
    expect(mapErrorToUiState("FORBIDDEN").clearSession).toBe(true);
    expect(mapErrorToUiState("ROOM_CAPACITY_REACHED")).toMatchObject({
      clearSession: false,
      recoverable: true,
    });
    expect(mapErrorToUiState("NETWORK_ERROR")).toMatchObject({
      clearSession: false,
      recoverable: true,
    });
    expect(mapErrorToUiState("SHORT_CODE_FORBIDDEN").recoverable).toBe(false);
  });

  it("flags terminal socket errors so clients never loop infinitely on revoked/ended sessions", () => {
    expect(isTerminalSocketError("UNAUTHORIZED")).toBe(true);
    expect(isTerminalSocketError("FORBIDDEN")).toBe(true);
    expect(isTerminalSocketError("PARTICIPANT_REMOVED")).toBe(true);
    expect(isTerminalSocketError("TRIP_ENDED")).toBe(true);
    expect(isTerminalSocketError("xhr poll error")).toBe(false);
  });

  it("maps terminal KILLED, COMPLETED, and EXPIRED reasons and clears all client room storage", () => {
    const killed = mapTerminalReasonToUiState("KILLED");
    expect(killed.title).toContain("Room Killed");
    expect(killed.clearSession).toBe(true);

    const completed = mapTerminalReasonToUiState("COMPLETED");
    expect(completed.title).toBe("Trip Completed");
    expect(completed.clearSession).toBe(true);

    const expired = mapTerminalReasonToUiState("EXPIRED");
    expect(expired.title).toBe("Trip Expired");
    expect(expired.clearSession).toBe(true);

    const local = createMemoryStorage();
    const session = createMemoryStorage();
    const roomId = "11111111-1111-4111-8111-111111111111";

    saveRoomSession(
      {
        roomId,
        participantId: "22222222-2222-4222-8222-222222222222",
        sessionToken: "eyJhbGciOiJIUzI1NiJ9.payload.sig",
        role: "CREATOR",
        inviteUrl: "https://dekhorasta.vercel.app/join#t=aBcDeFgHiJkLmNoPqRsTuVwXyZ012345",
        shortCode: "K7M4P9",
        lastSequence: 4,
        expiresAt: "2026-12-29T12:00:00.000Z",
      },
      local
    );
    saveCreatorInviteCache(
      roomId,
      {
        inviteUrl: "https://dekhorasta.vercel.app/join#t=aBcDeFgHiJkLmNoPqRsTuVwXyZ012345",
        shortCode: "K7M4P9",
      },
      session
    );
    session.setItem(`rl:seq:${roomId}`, "4");

    cleanupRoomClientState(roomId, local, session);
    expect(readRoomSession(roomId, local)).toBeNull();
    expect(readCreatorInviteCache(roomId, session)).toBeNull();
    expect(session.getItem(`rl:seq:${roomId}`)).toBeNull();

    // Private browsing throwing storage must never throw during terminal cleanup
    expect(() =>
      cleanupRoomClientState(roomId, createThrowingStorage(), createThrowingStorage())
    ).not.toThrow();
  });

  it("updates both localStorage session and sessionStorage creator cache on rotatedInvite", () => {
    const local = createMemoryStorage();
    const session = createMemoryStorage();
    const roomId = "11111111-1111-4111-8111-111111111111";

    saveRoomSession(
      {
        roomId,
        participantId: "22222222-2222-4222-8222-222222222222",
        sessionToken: "eyJhbGciOiJIUzI1NiJ9.payload.sig",
        role: "CREATOR",
        inviteUrl: "https://dekhorasta.vercel.app/join#t=oldToken01234567890123456789",
        shortCode: "K7M4P9",
        lastSequence: 2,
        expiresAt: "2026-12-29T12:00:00.000Z",
      },
      local
    );

    const newUrl = "https://dekhorasta.vercel.app/join#t=newRotatedToken0123456789012345";
    updateCreatorInviteSession(roomId, { inviteUrl: newUrl, shortCode: "R8N5Q2" }, local, session);

    expect(readRoomSession(roomId, local)).toMatchObject({
      inviteUrl: newUrl,
      shortCode: "R8N5Q2",
      lastSequence: 2,
    });
    expect(readCreatorInviteCache(roomId, session)).toEqual({
      inviteUrl: newUrl,
      shortCode: "R8N5Q2",
    });

    // Participant removed UI state matches exact copy and clears session
    const removedState = mapErrorToUiState("PARTICIPANT_REMOVED");
    expect(removedState.title).toBe("You were removed from this trip");
    expect(removedState.clearSession).toBe(true);
  });

  it("discovers active rl:room:* sessions on Home and automatically prunes expired or corrupted entries", () => {
    const local = createMemoryStorage();
    const session = createMemoryStorage();
    const nowMs = Date.parse("2026-12-29T10:00:00.000Z");

    const activeRoomId = "11111111-1111-4111-8111-111111111111";
    const expiredRoomId = "22222222-2222-4222-8222-222222222222";
    const corruptRoomId = "33333333-3333-4333-8333-333333333333";

    saveRoomSession(
      {
        roomId: activeRoomId,
        participantId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        sessionToken: "active-token",
        role: "CREATOR",
        title: "M-2 Islamabad Convoy",
        shortCode: "K7M4P9",
        lastSequence: 1,
        expiresAt: "2026-12-29T14:00:00.000Z",
      },
      local
    );
    saveRoomSession(
      {
        roomId: expiredRoomId,
        participantId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        sessionToken: "expired-token",
        role: "TRAVELER",
        title: "Yesterday Convoy",
        lastSequence: 2,
        expiresAt: "2026-12-29T09:00:00.000Z",
      },
      local
    );
    local.setItem(`rl:room:${corruptRoomId}`, "{not-valid-json");
    local.setItem("unrelated:key", "keep-me");

    const discovered = listActiveRoomSessions(nowMs, local, session);
    expect(discovered).toHaveLength(1);
    expect(discovered[0]?.roomId).toBe(activeRoomId);
    expect(discovered[0]?.title).toBe("M-2 Islamabad Convoy");

    // Expired & corrupted entries were pruned; unrelated keys stay untouched.
    expect(local.getItem(`rl:room:${expiredRoomId}`)).toBeNull();
    expect(local.getItem(`rl:room:${corruptRoomId}`)).toBeNull();
    expect(local.getItem("unrelated:key")).toBe("keep-me");

    // Metadata update refreshes cached title without altering tokens or sequence.
    updateRoomSessionMetadata(activeRoomId, { title: "Updated M-2 Convoy" }, local);
    expect(readRoomSession(activeRoomId, local)).toMatchObject({
      title: "Updated M-2 Convoy",
      sessionToken: "active-token",
      lastSequence: 1,
    });
  });

  it("detects duplicate joins on /join via shortCode, inviteUrl token, or title+expiresAt without leaking roomId", () => {
    const token = "aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789";
    const sessions: RoomSessionRecord[] = [
      {
        roomId: "11111111-1111-4111-8111-111111111111",
        participantId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        sessionToken: "jwt-a",
        role: "CREATOR",
        title: "Lahore to Murree",
        inviteUrl: `https://dekhorasta.vercel.app/join#t=${token}`,
        shortCode: "K7M4P9",
        lastSequence: 0,
        expiresAt: "2026-12-29T16:00:00.123Z",
      },
      {
        roomId: "22222222-2222-4222-8222-222222222222",
        participantId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        sessionToken: "jwt-b",
        role: "TRAVELER",
        title: "Faisalabad Run",
        lastSequence: 0,
        expiresAt: "2026-12-29T18:30:00.456Z",
      },
    ];

    // 1. Match by 6-char short code (case-insensitive)
    expect(
      findMatchingActiveRoomSession(sessions, { kind: "code", value: "k7m4p9" }, null)?.roomId
    ).toBe("11111111-1111-4111-8111-111111111111");

    // 2. Match by fragment token on creator's saved inviteUrl
    expect(
      findMatchingActiveRoomSession(sessions, { kind: "token", value: token }, null)?.roomId
    ).toBe("11111111-1111-4111-8111-111111111111");

    // 3. Match by preview title + exact millisecond expiresAt (for Traveler who joined via token)
    expect(
      findMatchingActiveRoomSession(
        sessions,
        { kind: "token", value: "otherTokenWith24BytesLength1234567890" },
        { title: "Faisalabad Run", expiresAt: "2026-12-29T18:30:00.456Z" }
      )?.roomId
    ).toBe("22222222-2222-4222-8222-222222222222");

    // 4. Non-matching trip returns null cleanly
    expect(
      findMatchingActiveRoomSession(
        sessions,
        { kind: "code", value: "R8N5Q2" },
        { title: "Another Convoy", expiresAt: "2026-12-29T20:00:00.000Z" }
      )
    ).toBeNull();
  });

  it("preserves localStorage on offline/transient End or Leave failures (never clears before server confirmation)", () => {
    const local = createMemoryStorage();
    const roomId = "11111111-1111-4111-8111-111111111111";

    saveRoomSession(
      {
        roomId,
        participantId: "22222222-2222-4222-8222-222222222222",
        sessionToken: "eyJhbGciOiJIUzI1NiJ9.payload.sig",
        role: "TRAVELER",
        title: "Offline Safety Test",
        lastSequence: 3,
        expiresAt: "2026-12-29T16:00:00.000Z",
      },
      local
    );

    const transientCodes = ["NETWORK_ERROR", "INTERNAL_ERROR", "RATE_LIMITED"] as const;
    for (const code of transientCodes) {
      const uiState = mapErrorToUiState(code);
      expect(uiState.clearSession).toBe(false);
      expect(uiState.recoverable).toBe(true);
      if (uiState.clearSession) {
        cleanupRoomClientState(roomId, local);
      }
      expect(readRoomSession(roomId, local)).not.toBeNull();
    }
  });
});
