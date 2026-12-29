import * as SecureStore from "expo-secure-store";
import type { SecureStoreAdapter } from "./secureSessionStore";

/**
 * Uses AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY so iOS background location wakeups can still read
 * the encrypted session JWT while the device screen is locked, without iCloud backup.
 */
const SECURE_STORE_OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
};

export function createExpoSecureStoreAdapter(): SecureStoreAdapter {
  return {
    getItemAsync(key: string) {
      return SecureStore.getItemAsync(key, SECURE_STORE_OPTIONS);
    },
    setItemAsync(key: string, value: string) {
      return SecureStore.setItemAsync(key, value, SECURE_STORE_OPTIONS);
    },
    deleteItemAsync(key: string) {
      return SecureStore.deleteItemAsync(key, SECURE_STORE_OPTIONS);
    },
  };
}
