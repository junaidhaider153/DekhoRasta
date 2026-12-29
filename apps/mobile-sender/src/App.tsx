import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Alert,
  AppState,
  Pressable,
  SafeAreaView,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import {
  ClientToServerEvents,
  ServerToClientEvents,
  TripErrorPayloadSchema,
  TripTerminalEventSchema,
  type FlareType,
  type PreviewTripResponseSchema,
  type TripMode,
} from "@rastalive/contracts";
import { StatusBar } from "expo-status-bar";
import { io as ioClient, type Socket } from "socket.io-client";
import type { z } from "zod";
import {
  MobileApiError,
  createTrip,
  getDefaultApiBaseUrl,
  getTripState,
  joinTrip,
  parseJoinCredentialInput,
  previewTrip,
} from "./api/mobileApiClient";
import {
  MOBILE_EMERGENCY_HOLD_MS,
  MOBILE_FLARE_OPTIONS,
  MobileFlareSender,
  type FlareDeliveryState,
} from "./flares/flareSender";
import {
  FORCE_QUIT_LIMITATION_DISCLOSURE,
  startBackgroundLocationUpdates,
} from "./location/backgroundTrackingOptions";
import type { UploaderStatusSnapshot } from "./location/backgroundUploader";
import { readSafeBatteryPct } from "./location/batteryTelemetry";
import { createExpoPermissionAdapter } from "./permissions/expoPermissionAdapter";
import {
  readLocationPermissions,
  requestLocationPermissionsSequentially,
  type LocationPermissionSnapshot,
} from "./permissions/locationPermissions";
import {
  mobileBackgroundUploader,
  mobileBatteryAdapter,
  mobileLocationRunner,
  mobileSessionManager,
} from "./runtime/mobileRuntime";
import type { MobileTripSession } from "./session/secureSessionStore";
import {
  executeEndOrKillTrip,
  executeLeaveTrip,
  stopActiveSharing,
  teardownLocalTripSession,
} from "./session/tripLifecycle";
import {
  BACKGROUND_LOCATION_TASK_NAME,
  defaultBackgroundFixSink,
} from "./tasks/locationBatchFilter";

type PreviewData = z.infer<typeof PreviewTripResponseSchema>;

function statusPillLabel(status: string): string {
  if (status === "granted" || status === "full") return "Granted";
  if (status === "denied" || status === "reduced") return "Action Needed";
  return "Not Set";
}

function isStatusOk(status: string): boolean {
  return status === "granted" || status === "full";
}

function formatUploadAge(iso: string | null, nowMs: number): string {
  if (!iso) return "No uploads yet";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "Updated recently";
  const sec = Math.max(0, Math.round((nowMs - ms) / 1000));
  if (sec < 5) return "Just now";
  if (sec < 60) return `${sec}s ago`;
  return `${Math.floor(sec / 60)}m ago`;
}

export default function App() {
  const permissionAdapter = useMemo(() => createExpoPermissionAdapter(), []);
  const defaultApiUrl = useMemo(() => getDefaultApiBaseUrl(), []);

  const [permissions, setPermissions] = useState<LocationPermissionSnapshot | null>(null);
  const [session, setSession] = useState<MobileTripSession | null>(null);
  const [sessionLoaded, setSessionLoaded] = useState(false);
  const [taskRunning, setTaskRunning] = useState(false);
  const [socketConnected, setSocketConnected] = useState(false);
  const [uploaderStatus, setUploaderStatus] = useState<UploaderStatusSnapshot>(() =>
    mobileBackgroundUploader.getStatus()
  );
  const [batteryPct, setBatteryPct] = useState<number | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Entry form state (Start vs Join)
  const [entryTab, setEntryTab] = useState<"START" | "JOIN">("START");
  const [apiBaseUrl, setApiBaseUrl] = useState(defaultApiUrl);
  const [displayName, setDisplayName] = useState("");
  const [tripTitle, setTripTitle] = useState("");
  const [tripMode, setTripMode] = useState<TripMode>("CONVOY");
  const [joinInput, setJoinInput] = useState("");
  const [joinPreview, setJoinPreview] = useState<PreviewData | null>(null);

  // Active trip UI state
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [terminalNotice, setTerminalNotice] = useState<string | null>(null);
  const [killConfirmStep, setKillConfirmStep] = useState(false);
  const [flareState, setFlareState] = useState<FlareDeliveryState>({ status: "IDLE" });
  const [holdingEmergency, setHoldingEmergency] = useState(false);

  const socketRef = useRef<Socket | null>(null);
  const emergencyHoldTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const disconnectSocket = useCallback(() => {
    if (socketRef.current) {
      socketRef.current.removeAllListeners();
      socketRef.current.disconnect();
      socketRef.current = null;
    }
    setSocketConnected(false);
  }, []);

  const flareSender = useMemo(
    () =>
      new MobileFlareSender({
        getSocket: () => socketRef.current,
        onStateChange: (next) => setFlareState(next),
      }),
    []
  );

  const refreshSystemState = useCallback(async () => {
    try {
      const [permSnap, started, savedSession, bat] = await Promise.all([
        readLocationPermissions(permissionAdapter),
        mobileLocationRunner.hasStartedLocationUpdatesAsync(BACKGROUND_LOCATION_TASK_NAME),
        mobileSessionManager.loadSession(),
        readSafeBatteryPct(mobileBatteryAdapter),
      ]);
      setPermissions(permSnap);
      setTaskRunning(started);
      setSession(savedSession);
      setBatteryPct(bat);
      setUploaderStatus(mobileBackgroundUploader.getStatus());
      setSessionLoaded(true);

      // Verify restored session is still live on the server; auto-stop on 401/403/410.
      if (savedSession) {
        try {
          await getTripState(
            savedSession.apiBaseUrl,
            savedSession.roomId,
            savedSession.sessionToken
          );
        } catch (err: unknown) {
          if (err instanceof MobileApiError && err.isTerminal) {
            await teardownLocalTripSession({
              sessionManager: mobileSessionManager,
              locationRunner: mobileLocationRunner,
              disconnectSocket,
            });
            setSession(null);
            setTaskRunning(false);
            setTerminalNotice(err.message);
          }
        }
      }
    } catch {
      setSessionLoaded(true);
      setErrorMessage("Could not check device location permissions.");
    }
  }, [permissionAdapter, disconnectSocket]);

  useEffect(() => {
    void refreshSystemState();

    const unsubStatus = mobileBackgroundUploader.subscribeStatus((snap) => {
      setUploaderStatus(snap);
      if (snap.lastBatteryPct !== null) {
        setBatteryPct(snap.lastBatteryPct);
      }
    });

    const unsubTerminal = mobileBackgroundUploader.onTerminalStop((_code, message) => {
      disconnectSocket();
      setSession(null);
      setTaskRunning(false);
      setTerminalNotice(message || "Trip ended. Background GPS stopped automatically.");
    });

    const appStateSub = AppState.addEventListener("change", (nextState) => {
      if (nextState === "active") {
        void refreshSystemState();
      }
    });

    const tick = setInterval(() => setNowMs(Date.now()), 1_000);

    return () => {
      unsubStatus();
      unsubTerminal();
      appStateSub.remove();
      clearInterval(tick);
      if (emergencyHoldTimerRef.current) {
        clearTimeout(emergencyHoldTimerRef.current);
      }
    };
  }, [refreshSystemState, disconnectSocket]);

  // Foreground Socket.IO connection for Road Flares & immediate terminal kill/removal handling.
  useEffect(() => {
    if (!session) {
      disconnectSocket();
      return;
    }

    const sock = ioClient(session.apiBaseUrl, {
      transports: ["websocket"],
      reconnection: true,
      reconnectionDelay: 1_500,
      reconnectionDelayMax: 10_000,
      auth: {
        token: session.sessionToken,
        roomId: session.roomId,
      },
    });
    socketRef.current = sock;

    const handleTerminal = async (notice: string) => {
      await teardownLocalTripSession({
        sessionManager: mobileSessionManager,
        locationRunner: mobileLocationRunner,
        disconnectSocket,
      });
      mobileBackgroundUploader.reset();
      defaultBackgroundFixSink.reset();
      setSession(null);
      setTaskRunning(false);
      setKillConfirmStep(false);
      setTerminalNotice(notice);
    };

    sock.on("connect", () => {
      setSocketConnected(true);
      sock.emit(ClientToServerEvents.TRIP_RESYNC, {});
    });

    sock.on("disconnect", () => {
      setSocketConnected(false);
    });

    sock.on("connect_error", (err: Error) => {
      setSocketConnected(false);
      if (
        err.message === "TRIP_ENDED" ||
        err.message === "PARTICIPANT_REMOVED" ||
        err.message === "UNAUTHORIZED" ||
        err.message === "FORBIDDEN"
      ) {
        void handleTerminal("This trip ended or your access was removed.");
      }
    });

    sock.on(ServerToClientEvents.TRIP_KILLED, (raw: unknown) => {
      const parsed = TripTerminalEventSchema.safeParse(raw);
      if (parsed.success) {
        void handleTerminal("Room killed — live location data erased and GPS stopped.");
      }
    });

    sock.on(ServerToClientEvents.TRIP_ENDED, (raw: unknown) => {
      const parsed = TripTerminalEventSchema.safeParse(raw);
      if (parsed.success) {
        void handleTerminal("Trip ended — background GPS stopped automatically.");
      }
    });

    sock.on(ServerToClientEvents.ERROR, (raw: unknown) => {
      const parsed = TripErrorPayloadSchema.safeParse(raw);
      if (!parsed.success) return;
      if (
        parsed.data.code === "PARTICIPANT_REMOVED" ||
        parsed.data.code === "TRIP_ENDED" ||
        parsed.data.code === "UNAUTHORIZED"
      ) {
        void handleTerminal(parsed.data.message);
      } else {
        setErrorMessage(parsed.data.message);
      }
    });

    return () => {
      sock.removeAllListeners();
      sock.disconnect();
      if (socketRef.current === sock) {
        socketRef.current = null;
      }
      setSocketConnected(false);
    };
  }, [session, disconnectSocket]);

  const confirmBackgroundRationale = useCallback((): Promise<boolean> => {
    return new Promise<boolean>((resolve) => {
      Alert.alert(
        "Allow Background Location ('Always')",
        "DekhoRasta needs 'Allow all the time' (Android) or 'Always' (iOS) so your trip keeps updating while your phone screen is locked. Zero permanent GPS history is stored.",
        [
          { text: "Not Now", style: "cancel", onPress: () => resolve(false) },
          { text: "Continue", onPress: () => resolve(true) },
        ],
        { cancelable: false }
      );
    });
  }, []);

  const handlePermissionAction = useCallback(async () => {
    if (!permissions || busy) return;
    setBusy(true);
    setErrorMessage(null);
    try {
      if (permissions.shouldOpenSettings) {
        await permissionAdapter.openSettings();
      } else {
        const nextSnap = await requestLocationPermissionsSequentially(permissionAdapter, {
          confirmBackgroundRationale,
        });
        setPermissions(nextSnap);
      }
    } catch {
      setErrorMessage("Unable to update location permission. Please try again.");
    } finally {
      setBusy(false);
    }
  }, [permissions, busy, permissionAdapter, confirmBackgroundRationale]);

  const handleStartTrip = useCallback(async () => {
    const trimmedName = displayName.trim();
    if (!trimmedName) {
      setErrorMessage("Enter your display name to start a trip.");
      return;
    }

    setBusy(true);
    setErrorMessage(null);
    setTerminalNotice(null);
    try {
      const title =
        tripTitle.trim().length >= 2 ? tripTitle.trim() : `${trimmedName}'s Trip`;
      const created = await createTrip(apiBaseUrl, {
        mode: tripMode,
        title,
        creatorDisplayName: trimmedName,
        vehicleType: "CAR",
      });

      mobileBackgroundUploader.reset();
      defaultBackgroundFixSink.reset();

      const saved = await mobileSessionManager.saveSession({
        roomId: created.roomId,
        participantId: created.participantId,
        sessionToken: created.sessionToken,
        role: "CREATOR",
        mode: created.snapshot.mode,
        title: created.snapshot.title,
        shortCode: created.shortCode,
        inviteUrl: created.inviteUrl,
        expiresAt: created.snapshot.expiresAt,
        lastSequence: 0,
        apiBaseUrl: apiBaseUrl.trim().replace(/\/+$/, ""),
      });

      setSession(saved);
      setKillConfirmStep(false);
      flareSender.reset();
    } catch (err: unknown) {
      setErrorMessage(
        err instanceof MobileApiError ? err.message : "Could not create trip. Check connection."
      );
    } finally {
      setBusy(false);
    }
  }, [displayName, tripTitle, tripMode, apiBaseUrl, flareSender]);

  const handlePreviewJoin = useCallback(async () => {
    const cred = parseJoinCredentialInput(joinInput);
    if (!cred) {
      setErrorMessage("Enter a valid 6-character code or paste a DekhoRasta #t= invite link.");
      return;
    }
    setBusy(true);
    setErrorMessage(null);
    try {
      const preview = await previewTrip(
        apiBaseUrl,
        cred.kind === "code" ? { shortCode: cred.value } : { inviteToken: cred.value }
      );
      setJoinPreview(preview);
    } catch (err: unknown) {
      setJoinPreview(null);
      setErrorMessage(err instanceof MobileApiError ? err.message : "Could not check invite.");
    } finally {
      setBusy(false);
    }
  }, [joinInput, apiBaseUrl]);

  const handleJoinTrip = useCallback(async () => {
    const cred = parseJoinCredentialInput(joinInput);
    const trimmedName = displayName.trim();
    if (!cred) {
      setErrorMessage("Enter a valid 6-character code or invite link.");
      return;
    }
    if (!trimmedName) {
      setErrorMessage("Enter your display name before joining.");
      return;
    }

    setBusy(true);
    setErrorMessage(null);
    setTerminalNotice(null);
    try {
      const joined = await joinTrip(apiBaseUrl, {
        ...(cred.kind === "code" ? { shortCode: cred.value } : { inviteToken: cred.value }),
        displayName: trimmedName,
        requestedRole: "TRAVELER",
        vehicleType: "CAR",
      });

      const selfMember = joined.snapshot.participants.find(
        (p) => p.id === joined.participantId
      );

      mobileBackgroundUploader.reset();
      defaultBackgroundFixSink.reset();

      const saved = await mobileSessionManager.saveSession({
        roomId: joined.roomId,
        participantId: joined.participantId,
        sessionToken: joined.sessionToken,
        role: selfMember?.role ?? "TRAVELER",
        mode: joined.snapshot.mode,
        title: joined.snapshot.title,
        shortCode: cred.kind === "code" ? cred.value : null,
        inviteUrl: null,
        expiresAt: joined.snapshot.expiresAt,
        lastSequence: 0,
        apiBaseUrl: apiBaseUrl.trim().replace(/\/+$/, ""),
      });

      setSession(saved);
      setJoinPreview(null);
      setKillConfirmStep(false);
      flareSender.reset();
    } catch (err: unknown) {
      setErrorMessage(err instanceof MobileApiError ? err.message : "Could not join trip.");
    } finally {
      setBusy(false);
    }
  }, [joinInput, displayName, apiBaseUrl, flareSender]);

  const handleToggleTracking = useCallback(async () => {
    if (!session || busy) return;
    setBusy(true);
    setErrorMessage(null);
    try {
      if (taskRunning) {
        const res = await stopActiveSharing(session, {
          sessionManager: mobileSessionManager,
          locationRunner: mobileLocationRunner,
          disconnectSocket,
        });
        setTaskRunning(false);
        if (!res.ok) {
          if (res.sessionWiped) {
            setSession(null);
            setTerminalNotice(res.errorMessage);
          } else {
            setErrorMessage(res.errorMessage);
          }
        }
      } else {
        await startBackgroundLocationUpdates(mobileLocationRunner);
        setTaskRunning(true);
      }
    } catch {
      setErrorMessage("Could not change background GPS state.");
    } finally {
      setBusy(false);
    }
  }, [session, busy, taskRunning, disconnectSocket]);

  const handleShareInvite = useCallback(async () => {
    if (!session) return;
    const parts: string[] = [`Join my DekhoRasta trip "${session.title}"`];
    if (session.shortCode) parts.push(`Code: ${session.shortCode}`);
    if (session.inviteUrl) parts.push(session.inviteUrl);
    try {
      await Share.share({ message: parts.join("\n") });
    } catch {
      // Ignore user cancel.
    }
  }, [session]);

  const handleSendFlare = useCallback(
    async (flareType: FlareType) => {
      const coords = mobileBackgroundUploader.getLastGoodCoords();
      if (!coords) {
        setErrorMessage("Start GPS sharing and wait for a first fix before sending a Road Flare.");
        return;
      }
      setErrorMessage(null);
      await flareSender.send(flareType, coords);
    },
    [flareSender]
  );

  const handleEmergencyPressIn = useCallback(() => {
    setHoldingEmergency(true);
    emergencyHoldTimerRef.current = setTimeout(() => {
      setHoldingEmergency(false);
      void handleSendFlare("EMERGENCY");
    }, MOBILE_EMERGENCY_HOLD_MS);
  }, [handleSendFlare]);

  const handleEmergencyPressOut = useCallback(() => {
    setHoldingEmergency(false);
    if (emergencyHoldTimerRef.current) {
      clearTimeout(emergencyHoldTimerRef.current);
      emergencyHoldTimerRef.current = null;
    }
  }, []);

  const handleEndOrKill = useCallback(
    async (action: "COMPLETE" | "KILL") => {
      if (!session || busy) return;
      setBusy(true);
      setErrorMessage(null);
      try {
        const res = await executeEndOrKillTrip(session, action, {
          sessionManager: mobileSessionManager,
          locationRunner: mobileLocationRunner,
          disconnectSocket,
        });
        if (res.ok) {
          mobileBackgroundUploader.reset();
          defaultBackgroundFixSink.reset();
          setSession(null);
          setTaskRunning(false);
          setKillConfirmStep(false);
          setTerminalNotice(
            action === "KILL"
              ? "Room killed — live location data erased and GPS stopped."
              : "Trip completed — active GPS stopped."
          );
        } else {
          if (res.sessionWiped) {
            setSession(null);
            setTaskRunning(false);
            setTerminalNotice(res.errorMessage);
          } else {
            // Offline safety: session preserved for retry.
            setErrorMessage(res.errorMessage);
          }
        }
      } finally {
        setBusy(false);
      }
    },
    [session, busy, disconnectSocket]
  );

  const handleLeave = useCallback(async () => {
    if (!session || busy) return;
    setBusy(true);
    setErrorMessage(null);
    try {
      const res = await executeLeaveTrip(session, {
        sessionManager: mobileSessionManager,
        locationRunner: mobileLocationRunner,
        disconnectSocket,
      });
      if (res.ok) {
        mobileBackgroundUploader.reset();
        defaultBackgroundFixSink.reset();
        setSession(null);
        setTaskRunning(false);
        setTerminalNotice("You left the trip and live GPS sharing stopped.");
      } else if (res.sessionWiped) {
        setSession(null);
        setTaskRunning(false);
        setTerminalNotice(res.errorMessage);
      } else {
        setErrorMessage(res.errorMessage);
      }
    } finally {
      setBusy(false);
    }
  }, [session, busy, disconnectSocket]);

  const primaryPermissionCta = permissions?.shouldOpenSettings
    ? "Open OS Settings"
    : permissions?.readiness === "NEEDS_BACKGROUND"
      ? "Allow Background ('Always')"
      : "Allow Location Access";

  const canBroadcastFlares =
    session !== null && (session.role === "CREATOR" || session.role === "TRAVELER");

  return (
    <SafeAreaView style={styles.safeArea}>
      <StatusBar style="light" />
      <ScrollView contentContainerStyle={styles.container}>
        <View style={styles.header}>
          <Text style={styles.brandBadge}>DEKHORASTA · NATIVE SENDER</Text>
          <Text style={styles.title}>
            {session ? session.title : "Locked-Screen GPS Companion"}
          </Text>
          {session ? (
            <Text style={styles.subtitle}>
              {session.mode} · {socketConnected ? "Connected" : "Background HTTP / Reconnecting"}
              {batteryPct !== null ? ` · Battery ${batteryPct}%` : ""}
            </Text>
          ) : (
            <Text style={styles.subtitle}>
              Start or join a live DekhoRasta trip with persistent background GPS.
            </Text>
          )}
        </View>

        {terminalNotice ? (
          <View style={styles.noticeBox}>
            <Text style={styles.noticeText}>{terminalNotice}</Text>
          </View>
        ) : null}

        {errorMessage ? (
          <View style={styles.errorBox}>
            <Text style={styles.errorText}>{errorMessage}</Text>
          </View>
        ) : null}

        {/* Permissions Card (always visible until READY, compact once READY) */}
        {permissions && permissions.readiness !== "READY" ? (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Location Permissions Required</Text>

            <View style={styles.row}>
              <Text style={styles.rowLabel}>1. Foreground (While Using)</Text>
              <Text
                style={[
                  styles.pill,
                  isStatusOk(permissions.foreground) ? styles.pillOk : styles.pillWarn,
                ]}
              >
                {statusPillLabel(permissions.foreground)}
              </Text>
            </View>

            <View style={styles.row}>
              <Text style={styles.rowLabel}>2. Background (&quot;Always&quot;)</Text>
              <Text
                style={[
                  styles.pill,
                  isStatusOk(permissions.background) ? styles.pillOk : styles.pillWarn,
                ]}
              >
                {statusPillLabel(permissions.background)}
              </Text>
            </View>

            <View style={styles.row}>
              <Text style={styles.rowLabel}>3. Precise GPS Accuracy</Text>
              <Text
                style={[
                  styles.pill,
                  permissions.precise === "reduced" ? styles.pillWarn : styles.pillOk,
                ]}
              >
                {permissions.precise === "reduced"
                  ? "Approximate Only"
                  : permissions.precise === "full"
                    ? "Precise"
                    : "Pending"}
              </Text>
            </View>

            <View style={styles.guidanceBox}>
              <Text style={styles.guidanceTitle}>{permissions.guidanceTitle}</Text>
              <Text style={styles.guidanceBody}>{permissions.guidanceBody}</Text>
            </View>

            <Pressable
              disabled={busy}
              onPress={() => void handlePermissionAction()}
              style={({ pressed }) => [
                styles.primaryButton,
                (pressed || busy) && styles.buttonPressed,
              ]}
            >
              <Text style={styles.primaryButtonText}>{primaryPermissionCta}</Text>
            </Pressable>
          </View>
        ) : null}

        {/* Active Trip Dashboard OR Start/Join Entry */}
        {!sessionLoaded ? (
          <View style={styles.card}>
            <Text style={styles.metaText}>Restoring encrypted session...</Text>
          </View>
        ) : session ? (
          <>
            {/* Live Background GPS & Upload Card */}
            <View style={styles.card}>
              <View style={styles.row}>
                <Text style={styles.cardTitle}>Background GPS Sharing</Text>
                <Text style={[styles.pill, taskRunning ? styles.pillOk : styles.pillMuted]}>
                  {taskRunning ? "Sharing Live" : "Paused"}
                </Text>
              </View>

              <Text style={styles.metaText}>
                Uploads confirmed: {uploaderStatus.uploadCount} · Last:{" "}
                {formatUploadAge(uploaderStatus.lastUploadedAtIso, nowMs)}
              </Text>
              {batteryPct !== null ? (
                <Text style={styles.metaText}>Phone battery telemetry: {batteryPct}%</Text>
              ) : null}
              {uploaderStatus.lastErrorMessage ? (
                <Text style={styles.warnInlineText}>{uploaderStatus.lastErrorMessage}</Text>
              ) : null}

              <Pressable
                disabled={busy || (!taskRunning && permissions?.readiness !== "READY")}
                onPress={() => void handleToggleTracking()}
                style={({ pressed }) => [
                  taskRunning ? styles.dangerButton : styles.primaryButton,
                  (pressed || busy || (!taskRunning && permissions?.readiness !== "READY")) &&
                    styles.buttonDisabled,
                ]}
              >
                <Text style={styles.primaryButtonText}>
                  {taskRunning ? "Stop Background GPS" : "Start Background GPS"}
                </Text>
              </Pressable>

              {session.shortCode || session.inviteUrl ? (
                <Pressable
                  onPress={() => void handleShareInvite()}
                  style={({ pressed }) => [
                    styles.secondaryButton,
                    pressed && styles.buttonPressed,
                  ]}
                >
                  <Text style={styles.primaryButtonText}>
                    {session.shortCode
                      ? `Share Trip Invite (Code: ${session.shortCode})`
                      : "Share Trip Invite Link"}
                  </Text>
                </Pressable>
              ) : null}
            </View>

            {/* Foreground Road Flares Card (with press-and-hold Emergency & Failed · Retry) */}
            {canBroadcastFlares ? (
              <View style={styles.card}>
                <Text style={styles.cardTitle}>Road Flares</Text>
                <View style={styles.flareGrid}>
                  {MOBILE_FLARE_OPTIONS.map((opt) =>
                    opt.requiresHold ? (
                      <Pressable
                        key={opt.type}
                        onPressIn={handleEmergencyPressIn}
                        onPressOut={handleEmergencyPressOut}
                        style={({ pressed }) => [
                          styles.emergencyFlareBtn,
                          (pressed || holdingEmergency) && styles.buttonPressed,
                        ]}
                      >
                        <Text style={styles.primaryButtonText}>
                          {holdingEmergency ? "Keep Holding..." : opt.label}
                        </Text>
                      </Pressable>
                    ) : (
                      <Pressable
                        key={opt.type}
                        onPress={() => void handleSendFlare(opt.type)}
                        style={({ pressed }) => [
                          styles.flareChip,
                          pressed && styles.buttonPressed,
                        ]}
                      >
                        <Text style={styles.flareChipText}>{opt.label}</Text>
                      </Pressable>
                    )
                  )}
                </View>

                {flareState.status === "SENDING" ? (
                  <Text style={styles.metaText}>Sending {flareState.flareType} flare...</Text>
                ) : flareState.status === "SENT" ? (
                  <Text style={styles.okInlineText}>
                    Sent {flareState.flareType} flare to your trip room.
                  </Text>
                ) : flareState.status === "FAILED" ? (
                  <View style={styles.retryRow}>
                    <Text style={styles.warnInlineText}>
                      Failed ({flareState.flareType}): {flareState.reason}
                    </Text>
                    <Pressable
                      onPress={() => void flareSender.retry()}
                      style={styles.retryButton}
                    >
                      <Text style={styles.retryButtonText}>Failed · Retry</Text>
                    </Pressable>
                  </View>
                ) : null}
              </View>
            ) : null}

            {/* Trip End / Kill / Leave Controls */}
            <View style={styles.card}>
              <Text style={styles.cardTitle}>Trip Controls</Text>
              {session.role === "CREATOR" ? (
                <>
                  <Pressable
                    disabled={busy}
                    onPress={() => void handleEndOrKill("COMPLETE")}
                    style={({ pressed }) => [
                      styles.secondaryButton,
                      (pressed || busy) && styles.buttonDisabled,
                    ]}
                  >
                    <Text style={styles.primaryButtonText}>Complete Trip</Text>
                  </Pressable>

                  {!killConfirmStep ? (
                    <Pressable
                      disabled={busy}
                      onPress={() => setKillConfirmStep(true)}
                      style={({ pressed }) => [
                        styles.dangerOutlineButton,
                        (pressed || busy) && styles.buttonDisabled,
                      ]}
                    >
                      <Text style={styles.dangerOutlineText}>Kill Room (Erase Live Data)...</Text>
                    </Pressable>
                  ) : (
                    <View style={styles.killConfirmBox}>
                      <Text style={styles.errorText}>
                        Confirm Kill Room? This immediately erases all live coordinates, revokes
                        every invite, and disconnects everyone.
                      </Text>
                      <View style={styles.row}>
                        <Pressable
                          disabled={busy}
                          onPress={() => setKillConfirmStep(false)}
                          style={[styles.secondaryButton, styles.flexOne]}
                        >
                          <Text style={styles.primaryButtonText}>Cancel</Text>
                        </Pressable>
                        <Pressable
                          disabled={busy}
                          onPress={() => void handleEndOrKill("KILL")}
                          style={[styles.dangerButton, styles.flexOne]}
                        >
                          <Text style={styles.primaryButtonText}>Confirm Kill Now</Text>
                        </Pressable>
                      </View>
                    </View>
                  )}
                </>
              ) : (
                <Pressable
                  disabled={busy}
                  onPress={() => void handleLeave()}
                  style={({ pressed }) => [
                    styles.dangerButton,
                    (pressed || busy) && styles.buttonDisabled,
                  ]}
                >
                  <Text style={styles.primaryButtonText}>Leave Trip</Text>
                </Pressable>
              )}
            </View>
          </>
        ) : (
          /* Start or Join Trip Card */
          <View style={styles.card}>
            <View style={styles.tabRow}>
              <Pressable
                onPress={() => {
                  setEntryTab("START");
                  setErrorMessage(null);
                }}
                style={[styles.tabBtn, entryTab === "START" && styles.tabBtnActive]}
              >
                <Text
                  style={[styles.tabText, entryTab === "START" && styles.tabTextActive]}
                >
                  Start Trip
                </Text>
              </Pressable>
              <Pressable
                onPress={() => {
                  setEntryTab("JOIN");
                  setErrorMessage(null);
                }}
                style={[styles.tabBtn, entryTab === "JOIN" && styles.tabBtnActive]}
              >
                <Text
                  style={[styles.tabText, entryTab === "JOIN" && styles.tabTextActive]}
                >
                  Join Trip
                </Text>
              </Pressable>
            </View>

            <Text style={styles.inputLabel}>Your Name</Text>
            <TextInput
              value={displayName}
              onChangeText={setDisplayName}
              placeholder="e.g. Junaid (Civic)"
              placeholderTextColor="#64748b"
              maxLength={40}
              style={styles.input}
            />

            {entryTab === "START" ? (
              <>
                <Text style={styles.inputLabel}>Trip Title (optional)</Text>
                <TextInput
                  value={tripTitle}
                  onChangeText={setTripTitle}
                  placeholder="e.g. M-2 Lahore to Islamabad"
                  placeholderTextColor="#64748b"
                  maxLength={120}
                  style={styles.input}
                />

                <Text style={styles.inputLabel}>Trip Mode</Text>
                <View style={styles.tabRow}>
                  {(["CONVOY", "GUIDE_ME", "SAFE_TRIP"] as const).map((m) => (
                    <Pressable
                      key={m}
                      onPress={() => setTripMode(m)}
                      style={[styles.modeChip, tripMode === m && styles.modeChipActive]}
                    >
                      <Text
                        style={[styles.modeChipText, tripMode === m && styles.modeChipTextActive]}
                      >
                        {m === "CONVOY" ? "Convoy" : m === "GUIDE_ME" ? "Guide Me" : "Safe Trip"}
                      </Text>
                    </Pressable>
                  ))}
                </View>

                <Pressable
                  disabled={busy}
                  onPress={() => void handleStartTrip()}
                  style={({ pressed }) => [
                    styles.primaryButton,
                    (pressed || busy) && styles.buttonPressed,
                  ]}
                >
                  <Text style={styles.primaryButtonText}>
                    {busy ? "Creating..." : "Start Trip Room"}
                  </Text>
                </Pressable>
              </>
            ) : (
              <>
                <Text style={styles.inputLabel}>6-Character Code or Private #t= Invite Link</Text>
                <TextInput
                  value={joinInput}
                  onChangeText={(val) => {
                    setJoinInput(val);
                    setJoinPreview(null);
                  }}
                  placeholder="K7M4P9 or https://dekhorasta.vercel.app/join#t=..."
                  placeholderTextColor="#64748b"
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={styles.input}
                />

                {joinPreview ? (
                  <View style={styles.guidanceBox}>
                    <Text style={styles.guidanceTitle}>
                      {joinPreview.title} ({joinPreview.mode})
                    </Text>
                    <Text style={styles.guidanceBody}>
                      Temporary trip room verified. Tap Join Trip below to start sharing.
                    </Text>
                  </View>
                ) : null}

                <View style={styles.row}>
                  <Pressable
                    disabled={busy}
                    onPress={() => void handlePreviewJoin()}
                    style={[styles.secondaryButton, styles.flexOne]}
                  >
                    <Text style={styles.primaryButtonText}>Preview</Text>
                  </Pressable>
                  <Pressable
                    disabled={busy}
                    onPress={() => void handleJoinTrip()}
                    style={[styles.primaryButton, styles.flexOne]}
                  >
                    <Text style={styles.primaryButtonText}>
                      {busy ? "Joining..." : "Join Trip"}
                    </Text>
                  </Pressable>
                </View>
              </>
            )}

            <Text style={styles.inputLabel}>API Server URL</Text>
            <TextInput
              value={apiBaseUrl}
              onChangeText={setApiBaseUrl}
              autoCapitalize="none"
              autoCorrect={false}
              placeholder={defaultApiUrl}
              placeholderTextColor="#64748b"
              style={styles.input}
            />
          </View>
        )}

        {/* Honest Force-Quit Limitation Disclosure (TRD §2 / ADR-001) */}
        <View style={styles.disclosureBox}>
          <Text style={styles.disclosureTitle}>Important Background Limitation</Text>
          <Text style={styles.disclosureBody}>{FORCE_QUIT_LIMITATION_DISCLOSURE}</Text>
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
    backgroundColor: "#020617",
  },
  container: {
    padding: 20,
    gap: 16,
  },
  header: {
    gap: 6,
    marginBottom: 4,
  },
  brandBadge: {
    color: "#34d399",
    fontSize: 12,
    fontWeight: "700",
    letterSpacing: 1.2,
  },
  title: {
    color: "#f8fafc",
    fontSize: 24,
    fontWeight: "800",
  },
  subtitle: {
    color: "#94a3b8",
    fontSize: 14,
    lineHeight: 20,
  },
  card: {
    backgroundColor: "#0f172a",
    borderColor: "#1e293b",
    borderWidth: 1,
    borderRadius: 16,
    padding: 16,
    gap: 12,
  },
  cardTitle: {
    color: "#f8fafc",
    fontSize: 16,
    fontWeight: "700",
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  flexOne: {
    flex: 1,
  },
  rowLabel: {
    color: "#cbd5e1",
    fontSize: 14,
  },
  pill: {
    fontSize: 12,
    fontWeight: "700",
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
    overflow: "hidden",
  },
  pillOk: {
    backgroundColor: "#064e3b",
    color: "#6ee7b7",
  },
  pillWarn: {
    backgroundColor: "#451a03",
    color: "#fcd34d",
  },
  pillMuted: {
    backgroundColor: "#1e293b",
    color: "#94a3b8",
  },
  guidanceBox: {
    backgroundColor: "#020617",
    borderColor: "#1e293b",
    borderWidth: 1,
    borderRadius: 12,
    padding: 12,
    gap: 4,
  },
  guidanceTitle: {
    color: "#e2e8f0",
    fontSize: 13,
    fontWeight: "700",
  },
  guidanceBody: {
    color: "#94a3b8",
    fontSize: 12,
    lineHeight: 18,
  },
  metaText: {
    color: "#94a3b8",
    fontSize: 12,
  },
  okInlineText: {
    color: "#6ee7b7",
    fontSize: 12,
    fontWeight: "600",
  },
  warnInlineText: {
    color: "#fcd34d",
    fontSize: 12,
  },
  tabRow: {
    flexDirection: "row",
    gap: 8,
  },
  tabBtn: {
    flex: 1,
    minHeight: 42,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: "#334155",
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "#020617",
  },
  tabBtnActive: {
    borderColor: "#10b981",
    backgroundColor: "#064e3b",
  },
  tabText: {
    color: "#94a3b8",
    fontSize: 13,
    fontWeight: "600",
  },
  tabTextActive: {
    color: "#ecfdf5",
  },
  modeChip: {
    flex: 1,
    minHeight: 38,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: "#334155",
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "#020617",
  },
  modeChipActive: {
    borderColor: "#10b981",
    backgroundColor: "#065f46",
  },
  modeChipText: {
    color: "#94a3b8",
    fontSize: 12,
    fontWeight: "600",
  },
  modeChipTextActive: {
    color: "#ffffff",
  },
  inputLabel: {
    color: "#cbd5e1",
    fontSize: 12,
    fontWeight: "600",
  },
  input: {
    backgroundColor: "#020617",
    borderColor: "#334155",
    borderWidth: 1,
    borderRadius: 10,
    color: "#f8fafc",
    minHeight: 46,
    paddingHorizontal: 12,
    fontSize: 14,
  },
  flareGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  flareChip: {
    backgroundColor: "#1e293b",
    borderColor: "#334155",
    borderWidth: 1,
    borderRadius: 10,
    minHeight: 44,
    paddingHorizontal: 14,
    alignItems: "center",
    justifyContent: "center",
  },
  flareChipText: {
    color: "#f8fafc",
    fontSize: 13,
    fontWeight: "600",
  },
  emergencyFlareBtn: {
    width: "100%",
    backgroundColor: "#dc2626",
    borderRadius: 12,
    minHeight: 50,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 16,
  },
  retryRow: {
    gap: 8,
  },
  retryButton: {
    backgroundColor: "#d97706",
    borderRadius: 10,
    minHeight: 42,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 14,
  },
  retryButtonText: {
    color: "#020617",
    fontSize: 13,
    fontWeight: "800",
  },
  primaryButton: {
    backgroundColor: "#059669",
    minHeight: 48,
    borderRadius: 12,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 16,
  },
  secondaryButton: {
    backgroundColor: "#1e293b",
    borderColor: "#334155",
    borderWidth: 1,
    minHeight: 46,
    borderRadius: 12,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 16,
  },
  dangerButton: {
    backgroundColor: "#b91c1c",
    minHeight: 48,
    borderRadius: 12,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 16,
  },
  dangerOutlineButton: {
    borderColor: "#ef4444",
    borderWidth: 1,
    backgroundColor: "#450a0a",
    minHeight: 46,
    borderRadius: 12,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 16,
  },
  dangerOutlineText: {
    color: "#fecaca",
    fontSize: 13,
    fontWeight: "700",
  },
  killConfirmBox: {
    backgroundColor: "#450a0a",
    borderColor: "#991b1b",
    borderWidth: 1,
    borderRadius: 12,
    padding: 12,
    gap: 10,
  },
  buttonPressed: {
    opacity: 0.85,
  },
  buttonDisabled: {
    opacity: 0.45,
  },
  primaryButtonText: {
    color: "#ffffff",
    fontSize: 14,
    fontWeight: "700",
  },
  noticeBox: {
    backgroundColor: "#064e3b",
    borderColor: "#10b981",
    borderWidth: 1,
    borderRadius: 12,
    padding: 12,
  },
  noticeText: {
    color: "#ecfdf5",
    fontSize: 13,
  },
  errorBox: {
    backgroundColor: "#450a0a",
    borderColor: "#991b1b",
    borderWidth: 1,
    borderRadius: 12,
    padding: 12,
  },
  errorText: {
    color: "#fecaca",
    fontSize: 13,
  },
  disclosureBox: {
    backgroundColor: "#1e1b0d",
    borderColor: "#78350f",
    borderWidth: 1,
    borderRadius: 14,
    padding: 14,
    gap: 4,
  },
  disclosureTitle: {
    color: "#fcd34d",
    fontSize: 13,
    fontWeight: "700",
  },
  disclosureBody: {
    color: "#fef3c7",
    fontSize: 12,
    lineHeight: 18,
  },
});
