import {
  ParticipantRoleSchema,
  TripModeSchema,
} from "@rastalive/contracts";
import { z } from "zod";

export const SECURE_SESSION_KEY = "dekhorasta_active_trip_session_v1";

export const MobileTripSessionSchema = z.object({
  roomId: z.string().uuid(),
  participantId: z.string().uuid(),
  sessionToken: z.string().min(1),
  role: ParticipantRoleSchema,
  mode: TripModeSchema,
  title: z.string().min(1).max(120),
  shortCode: z.string().length(6).nullable(),
  inviteUrl: z.string().url().nullable(),
  expiresAt: z.string().datetime(),
  lastSequence: z.number().int().nonnegative().default(0),
  apiBaseUrl: z.string().url(),
});

export type MobileTripSession = z.infer<typeof MobileTripSessionSchema>;

export interface SecureStoreAdapter {
  getItemAsync(key: string): Promise<string | null>;
  setItemAsync(key: string, value: string): Promise<void>;
  deleteItemAsync(key: string): Promise<void>;
}

/**
 * Encrypted session persistence wrapper backed strictly by expo-secure-store (never AsyncStorage).
 * Zero plaintext logging of sessionToken, inviteUrl, or shortCode.
 */
export class MobileSessionManager {
  private readonly store: SecureStoreAdapter;
  private cached: MobileTripSession | null | undefined = undefined;

  constructor(store: SecureStoreAdapter) {
    this.store = store;
  }

  public async loadSession(nowMs: number = Date.now()): Promise<MobileTripSession | null> {
    try {
      const raw = await this.store.getItemAsync(SECURE_SESSION_KEY);
      if (!raw) {
        this.cached = null;
        return null;
      }
      const parsed = MobileTripSessionSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) {
        await this.wipeSession();
        return null;
      }
      const expMs = Date.parse(parsed.data.expiresAt);
      if (!Number.isFinite(expMs) || expMs <= nowMs) {
        await this.wipeSession();
        return null;
      }
      this.cached = parsed.data;
      return parsed.data;
    } catch {
      return this.cached ?? null;
    }
  }

  public async saveSession(session: MobileTripSession): Promise<MobileTripSession> {
    const validated = MobileTripSessionSchema.parse(session);
    await this.store.setItemAsync(SECURE_SESSION_KEY, JSON.stringify(validated));
    this.cached = validated;
    return validated;
  }

  public async updateSequence(nextSequence: number): Promise<void> {
    const current = this.cached ?? (await this.loadSession());
    if (!current) return;
    if (nextSequence <= current.lastSequence) return;
    await this.saveSession({
      ...current,
      lastSequence: nextSequence,
    });
  }

  public async wipeSession(): Promise<void> {
    this.cached = null;
    try {
      await this.store.deleteItemAsync(SECURE_SESSION_KEY);
    } catch {
      // Ignore delete failures when key does not exist.
    }
  }
}
