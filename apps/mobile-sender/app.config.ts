import type { ConfigContext, ExpoConfig } from "expo/config";

export default ({ config }: ConfigContext): ExpoConfig => ({
  ...config,
  name: "DekhoRasta",
  slug: "dekhorasta-sender",
  scheme: "dekhorasta",
  version: "0.2.0",
  orientation: "portrait",
  userInterfaceStyle: "dark",
  backgroundColor: "#020617",
  icon: "./assets/icon.png",
  ios: {
    bundleIdentifier: "app.dekhorasta.sender",
    supportsTablet: false,
    infoPlist: {
      UIBackgroundModes: ["location"],
      NSLocationWhenInUseUsageDescription:
        "DekhoRasta uses your location while you actively share a temporary Safe Trip with trusted guardians.",
      NSLocationAlwaysAndWhenInUseUsageDescription:
        "Allow Always location access so DekhoRasta can keep sharing your live Safe Trip position with your chosen guardians while your screen is locked. No permanent location history is stored.",
    },
  },
  android: {
    package: "app.dekhorasta.sender",
    adaptiveIcon: {
      foregroundImage: "./assets/adaptive-icon.png",
      backgroundColor: "#020617",
    },
    permissions: [
      "ACCESS_COARSE_LOCATION",
      "ACCESS_FINE_LOCATION",
      "ACCESS_BACKGROUND_LOCATION",
      "FOREGROUND_SERVICE",
      "FOREGROUND_SERVICE_LOCATION",
      "WAKE_LOCK",
    ],
  },
  plugins: [
    [
      "expo-location",
      {
        locationWhenInUsePermission:
          "DekhoRasta uses your location while you actively share a temporary Safe Trip with trusted guardians.",
        locationAlwaysAndWhenInUsePermission:
          "Allow Always location access so DekhoRasta can keep sharing your live Safe Trip position while your screen is locked. No permanent history is stored.",
        isIosBackgroundLocationEnabled: true,
        isAndroidBackgroundLocationEnabled: true,
        isAndroidForegroundServiceEnabled: true,
      },
    ],
    "expo-secure-store",
  ],
});
