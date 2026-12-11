import AsyncStorage from "@react-native-async-storage/async-storage";

/** The server address and App lock choice, kept on the phone. */
export interface AppPrefs { server: string | null; lock: boolean }
const KEY = "sampmail.app.v1";

export async function loadPrefs(): Promise<AppPrefs> {
  try { const raw = await AsyncStorage.getItem(KEY); if (raw) return { server: null, lock: false, ...JSON.parse(raw) }; } catch { /* first run */ }
  return { server: null, lock: false };
}
export async function savePrefs(p: AppPrefs) { await AsyncStorage.setItem(KEY, JSON.stringify(p)); }
