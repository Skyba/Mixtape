import AsyncStorage from "@react-native-async-storage/async-storage";

const KEY = "bluetoothMics";

/**
 * Bluetooth devices picked as the mic, by name. Remembered per device, so a
 * lapel mic picked once is used whenever it is connected, while earbuds that
 * were never picked stay out of it.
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
