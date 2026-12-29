import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Alert,
  AppState,
  Pressable,
  SafeAreaView,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { StatusBar } from "expo-status-bar";
import {
  FORCE_QUIT_LIMITATION_DISCLOSURE,
  startBackgroundLocationUpdates,
  stopBackgroundLocationUpdates,
} from "./location/backgroundTrackingOptions";
import { createExpoBackgroundLocationAdapter } from "./location/expoBackgroundLocationAdapter";
import { createExpoPermissionAdapter } from "./permissions/expoPermissionAdapter";
import {
  readLocationPermissions,
  requestLocationPermissionsSequentially,
  type LocationPermissionSnapshot,
} from "./permissions/locationPermissions";
import {
  BACKGROUND_LOCATION_TASK_NAME,
  defaultBackgroundFixSink,
  type BackgroundTaskDiagnostics,
} from "./tasks/locationBatchFilter";

function statusPillLabel(status: string): string {
  if (status === "granted" || status === "full") return "Granted";
  if (status === "denied" || status === "reduced") return "Action Needed";
  return "Not Set";
}

function isStatusOk(status: string): boolean {
  return status === "granted" || status === "full";
}

export default function App() {
  const permissionAdapter = useMemo(() => createExpoPermissionAdapter(), []);
  const locationAdapter = useMemo(() => createExpoBackgroundLocationAdapter(), []);

  const [permissions, setPermissions] = useState<LocationPermissionSnapshot | null>(null);
  const [taskRunning, setTaskRunning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [diagnostics, setDiagnostics] = useState<BackgroundTaskDiagnostics>(() =>
    defaultBackgroundFixSink.getDiagnostics()
  );

  const refreshState = useCallback(async () => {
    try {
      const [permSnap, started] = await Promise.all([
        readLocationPermissions(permissionAdapter),
        locationAdapter.hasStartedLocationUpdatesAsync(BACKGROUND_LOCATION_TASK_NAME),
      ]);
      setPermissions(permSnap);
      setTaskRunning(started);
      setDiagnostics(defaultBackgroundFixSink.getDiagnostics());
    } catch {
      setErrorMessage("Could not check device location permissions.");
    }
  }, [permissionAdapter, locationAdapter]);

  useEffect(() => {
    void refreshState();

    const unsubscribeSink = defaultBackgroundFixSink.subscribe(() => {
      setDiagnostics(defaultBackgroundFixSink.getDiagnostics());
    });

    const appStateSub = AppState.addEventListener("change", (nextState) => {
      if (nextState === "active") {
        void refreshState();
      }
    });

    return () => {
      unsubscribeSink();
      appStateSub.remove();
    };
  }, [refreshState]);

  const confirmBackgroundRationale = useCallback((): Promise<boolean> => {
    return new Promise<boolean>((resolve) => {
      Alert.alert(
        "Allow Background Location ('Always')",
        "DekhoRasta needs 'Allow all the time' (Android) or 'Always' (iOS) so your Safe Trip keeps updating while your phone screen is locked. Zero permanent GPS history is stored.",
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

  const handleToggleBackgroundTask = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    setErrorMessage(null);
    try {
      if (taskRunning) {
        await stopBackgroundLocationUpdates(locationAdapter);
        setTaskRunning(false);
      } else {
        await startBackgroundLocationUpdates(locationAdapter);
        setTaskRunning(true);
      }
      setDiagnostics(defaultBackgroundFixSink.getDiagnostics());
    } catch {
      setErrorMessage("Could not change background location service state.");
    } finally {
      setBusy(false);
    }
  }, [busy, taskRunning, locationAdapter]);

  const primaryPermissionCta =
    permissions?.shouldOpenSettings
      ? "Open OS Settings"
      : permissions?.readiness === "NEEDS_BACKGROUND"
        ? "Allow Background ('Always')"
        : "Allow Location Access";

  return (
    <SafeAreaView style={styles.safeArea}>
      <StatusBar style="light" />
      <ScrollView contentContainerStyle={styles.container}>
        <View style={styles.header}>
          <Text style={styles.brandBadge}>DEKHORASTA · SAFE TRIP SENDER</Text>
          <Text style={styles.title}>Locked-Screen GPS Companion</Text>
          <Text style={styles.subtitle}>
            Configure foreground and background location permissions before starting a live Safe
            Trip.
          </Text>
        </View>

        {/* Permission Status Card */}
        <View style={styles.card}>
          <Text style={styles.cardTitle}>Location Permissions</Text>

          <View style={styles.row}>
            <Text style={styles.rowLabel}>1. Foreground (While Using)</Text>
            <Text
              style={[
                styles.pill,
                isStatusOk(permissions?.foreground ?? "") ? styles.pillOk : styles.pillWarn,
              ]}
            >
              {statusPillLabel(permissions?.foreground ?? "undetermined")}
            </Text>
          </View>

          <View style={styles.row}>
            <Text style={styles.rowLabel}>2. Background (&quot;Always&quot;)</Text>
            <Text
              style={[
                styles.pill,
                isStatusOk(permissions?.background ?? "") ? styles.pillOk : styles.pillWarn,
              ]}
            >
              {statusPillLabel(permissions?.background ?? "undetermined")}
            </Text>
          </View>

          <View style={styles.row}>
            <Text style={styles.rowLabel}>3. Precise GPS Accuracy</Text>
            <Text
              style={[
                styles.pill,
                permissions?.precise === "reduced" ? styles.pillWarn : styles.pillOk,
              ]}
            >
              {permissions?.precise === "reduced"
                ? "Approximate Only"
                : permissions?.precise === "full"
                  ? "Precise"
                  : "Pending"}
            </Text>
          </View>

          {permissions ? (
            <View style={styles.guidanceBox}>
              <Text style={styles.guidanceTitle}>{permissions.guidanceTitle}</Text>
              <Text style={styles.guidanceBody}>{permissions.guidanceBody}</Text>
            </View>
          ) : null}

          {permissions && permissions.readiness !== "READY" ? (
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
          ) : null}
        </View>

        {/* Local Background Task Status Card */}
        <View style={styles.card}>
          <View style={styles.row}>
            <Text style={styles.cardTitle}>Background Task</Text>
            <Text style={[styles.pill, taskRunning ? styles.pillOk : styles.pillMuted]}>
              {taskRunning ? "Active" : "Stopped"}
            </Text>
          </View>

          <Text style={styles.metaText}>Task ID: {BACKGROUND_LOCATION_TASK_NAME}</Text>
          <Text style={styles.metaText}>
            Validated samples received: {diagnostics.receivedCount} (filtered:{" "}
            {diagnostics.droppedCount})
          </Text>
          <Text style={styles.metaText}>
            Last sample: {diagnostics.lastUpdatedAtIso ?? "Waiting for start"}
          </Text>

          <Pressable
            disabled={busy || permissions?.readiness !== "READY"}
            onPress={() => void handleToggleBackgroundTask()}
            style={({ pressed }) => [
              taskRunning ? styles.dangerButton : styles.secondaryButton,
              (pressed || busy || permissions?.readiness !== "READY") && styles.buttonDisabled,
            ]}
          >
            <Text style={styles.primaryButtonText}>
              {taskRunning ? "Stop Background GPS Task" : "Test Local Background GPS Task"}
            </Text>
          </Pressable>
        </View>

        {errorMessage ? (
          <View style={styles.errorBox}>
            <Text style={styles.errorText}>{errorMessage}</Text>
          </View>
        ) : null}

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
  primaryButton: {
    backgroundColor: "#059669",
    minHeight: 50,
    borderRadius: 12,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 16,
  },
  secondaryButton: {
    backgroundColor: "#0f766e",
    minHeight: 48,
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
