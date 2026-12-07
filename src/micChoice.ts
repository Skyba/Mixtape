import AsyncStorage from "@react-native-async-storage/async-storage";

// A new key: the first version remembered every pick, and those picks are
// deliberately left behind rather than carried over as "always".
const KEY = "bluetoothMicsAlways";

/**
 * Bluetooth devices ticked "Always use when connected", by name. Off unless
 * ticked: an ordinary pick on the Record screen lasts one recording.
 */
export async function getBtMics(): Promise<string[]> {
  try {
    const raw = await AsyncStorage.getItem(KEY);
    return raw ? (JSON.parse(raw) as string[]) : [];
  } catch {
    return [];
  }
}

export async function setBtMics(names: string[]): Promise<void> {
  try {
    await AsyncStorage.setItem(KEY, JSON.stringify(names));
  } catch {}
}
