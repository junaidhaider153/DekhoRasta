import * as Location from "expo-location";
import { Linking } from "react-native";
import type {
  LocationPermissionAdapter,
  RawPermissionResponse,
  SimplePermissionStatus,
} from "./locationPermissions";

function toSimpleStatus(status: Location.PermissionStatus): SimplePermissionStatus {
  if (status === Location.PermissionStatus.GRANTED) return "granted";
  if (status === Location.PermissionStatus.DENIED) return "denied";
  return "undetermined";
}

function toRawResponse(
  res: Location.LocationPermissionResponse
): RawPermissionResponse {
  const androidAccuracy = res.android?.accuracy;
  const iosScope = res.ios?.scope;
  let accuracy: RawPermissionResponse["accuracy"] = undefined;

  if (androidAccuracy === "fine") accuracy = "fine";
  else if (androidAccuracy === "coarse") accuracy = "coarse";
  else if (androidAccuracy === "none") accuracy = "none";
  else if (iosScope === "whenInUse" || iosScope === "always") accuracy = "full";

  return {
    status: toSimpleStatus(res.status),
    canAskAgain: res.canAskAgain,
    accuracy,
  };
}

export function createExpoPermissionAdapter(): LocationPermissionAdapter {
  return {
    async getForegroundPermissionsAsync() {
      return toRawResponse(await Location.getForegroundPermissionsAsync());
    },
    async requestForegroundPermissionsAsync() {
      return toRawResponse(await Location.requestForegroundPermissionsAsync());
    },
    async getBackgroundPermissionsAsync() {
      return toRawResponse(await Location.getBackgroundPermissionsAsync());
    },
    async requestBackgroundPermissionsAsync() {
      return toRawResponse(await Location.requestBackgroundPermissionsAsync());
    },
    async openSettings() {
      await Linking.openSettings();
    },
  };
}
