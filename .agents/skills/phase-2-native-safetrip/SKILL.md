---
name: phase-2-native-safetrip
description: "Phase 2 Native Companion Sender & SAFE_TRIP (T2.1-T2.6): Expo/React Native locked-screen GPS, individual guardian links, PostGIS off-route/stop advisory anomalies, and emergency helper sheet."
---
# /phase-2-native-safetrip — Locked-Screen Native Sender & Guardian Engine

Read `docs/DEVELOPMENT_PLAN.md` (`T2.1`–`T2.6`), `docs/TRD.md` (§5), and `configs/geospatial.yaml`.

Execution order:
1. **T2.1:** Scaffold `apps/mobile-sender` (Expo Development Build — NOT Expo Go) linked to `@rastalive/contracts` with `expo-location` + `expo-task-manager` (top-level `TaskManager.defineTask`, Android `FOREGROUND_SERVICE_LOCATION` + persistent notification + `ACCESS_BACKGROUND_LOCATION`, iOS `UIBackgroundModes: ["location"]` + `Always` flow).
2. **T2.2:** Wire native sender to the exact same `apps/api` REST + Socket.IO endpoints with native battery % reporting and honest force-quit limitation disclosure.
3. **T2.3:** Implement individual per-guardian 192-bit `SAFE_TRIP` invite tokens and individual guardian revocation (`DELETE /participants/:pid`).
4. **T2.4:** Implement `guardian` module (`apps/api/src/modules/guardian/`): PostGIS `ST_Distance` corridor deviation (`>500m` for `>45s`), unplanned stop (`<40m` for `>5min` while `>300m` from dest and no active CHAI/FUEL flare), `LOW_BATTERY` (`<12%`), and `SIGNAL_LOST` (`>90s`) — strictly framed as advisory anomalies.
5. **T2.5:** Implement Web Push / mobile push guardian alert delivery + Pakistan emergency helper sheet (`tel:15`, `tel:1122`, `tel:130`, 1-tap Copy GPS Coordinates, explicit non-dispatch disclaimer).
6. **T2.6:** Run 30-minute locked-screen pocket tests across physical Android 13–15 and iOS devices; log results in `reports/phase2_native_matrix.md`.
