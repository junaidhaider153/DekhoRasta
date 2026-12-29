import * as Battery from "expo-battery";
import type { BatteryReaderAdapter } from "./batteryTelemetry";

export function createExpoBatteryAdapter(): BatteryReaderAdapter {
  return {
    getBatteryLevelAsync() {
      return Battery.getBatteryLevelAsync();
    },
  };
}
