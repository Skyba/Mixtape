import { useEffect, useState } from "react";
import { registerUploadTask } from "./src/background";
import { replayOutbox } from "./src/outbox";
import { isCanonical, startListener, stopListener, pullTranscripts, flushUploads } from "./src/cloud";
import { View, Text } from "react-native";
import { runLocalMigration } from "./src/localMigration";
import { detectLayout } from "./src/recordings";
import { readPending, clearPending } from "./src/pendingTake";
import { processStop, processStopLive, isRecordingInProgress } from "./src/recordingFlow";
import { isPlayable } from "./src/mp4";
import * as FileSystem from "expo-file-system/legacy";
import { canUploadNow } from "./src/network";
import { AppState } from "react-native";
import * as Font from "expo-font";
import { StatusBar } from "expo-status-bar";
import { NavigationContainer, DarkTheme } from "@react-navigation/native";
import { createNativeStackNavigator } from "@react-navigation/native-stack";
import { createBottomTabNavigator } from "@react-navigation/bottom-tabs";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import ErrorBoundary from "./src/ErrorBoundary";
import RecordScreen from "./src/screens/RecordScreen";
import LibraryScreen from "./src/screens/LibraryScreen";
import RecordingDetailScreen from "./src/screens/RecordingDetailScreen";
import SettingsScreen from "./src/screens/SettingsScreen";
import LoginScreen from "./src/screens/LoginScreen";
import ApiKeysScreen from "./src/screens/ApiKeysScreen";
import VoiceEnrollScreen from "./src/screens/VoiceEnrollScreen";
import { initNotifications } from "./src/notifications";
import {
  flushPendingUploads,
  pullCloudTranscripts,
  reconcileFromCloud,
  retryPendingMerges,
  retryPendingTranscriptions,
} from "./src/recordingFlow";
import { logEvent, getLogText } from "./src/log";
import { uploadDebugLog, authReady, watchAuth, onSignedIn, onSignedOut, updateShare } from "./src/firebase";
import { getSettings } from "./src/storage";
import { Recording } from "./src/types";

export type RootStackParamList = {
  Tabs: undefined;
  Detail: { rec: Recording; remote?: boolean };
  Login: undefined;
  ApiKeys: undefined;
  VoiceEnroll: undefined;
};

const Tab = createBottomTabNavigator();
const Stack = createNativeStackNavigator<RootStackParamList>();

const TAB_ICONS: Record<string, keyof typeof Ionicons.glyphMap> = {
  Record: "mic",
  Library: "albums",
  Settings: "settings",
};

function Tabs() {
  return (
    <Tab.Navigator
      screenOptions={({ route }) => ({
        headerShown: false,
        tabBarStyle: {
          backgroundColor: "#0f1115",
          borderTopColor: "#23262d",
        },
        tabBarActiveTintColor: "#3b82f6",
        tabBarInactiveTintColor: "#6b7280",
        tabBarIcon: ({ color, size, focused }) => (
          <Ionicons
            name={
              focused
                ? TAB_ICONS[route.name]
                : (`${TAB_ICONS[route.name]}-outline` as keyof typeof Ionicons.glyphMap)
            }
            size={size}
            color={color}
          />
        ),
      })}
    >
      <Tab.Screen name="Record" component={RecordScreen} />
      <Tab.Screen name="Library" component={LibraryScreen} />
      <Tab.Screen name="Settings" component={SettingsScreen} />
    </Tab.Navigator>
  );
}

/**
 * A take whose app died mid-recording: save what is on disk, stamped with
 * its real start. Cold launch only — nothing can be recording yet.
 */
async function savePendingTake(settings: any) {
  if (isRecordingInProgress()) return;
  const p = await readPending();
  if (!p) return;
  // Already saved (the app died after the save, before the marker went).
  const { listRecordings } = await import("./src/recordings");
  if ((await listRecordings()).some((r) => r.id === p.startedAt)) { await clearPending(); return; }
  logEvent(`saving interrupted take from ${p.startedAt}${p.segments ? ` (${p.segments.length} segments)` : ""}`);
  try {
    const { startedAt, segments, live, ...args } = p;
    // The take's public live page still says "live". The save carries the
    // shareId, and the server closes the link when the recording is created,
    // but that waits for an upload; this marks it ended now. Best-effort.
    if (live && p.shareId) updateShare(p.shareId, { live: false }).catch(() => {});
    if (segments) {
      // Finished segments only: the one being written when the app died was
      // never closed. It stays in the cache list, marked interrupted.
      await processStopLive({
        ...args, recordedAt: startedAt, segmentUris: segments, liveText: "",
        durationSeconds: 0, settings, transcribeAfterMerge: true,
        provisionalTopic: live ? undefined : "untitled",
      });
      return;
    }
    // The recorder never finalised this file, so it has no index. Saved as
    // healthy it would upload into the create-only audio slot and block the
    // repaired file for good.
    const info = await FileSystem.getInfoAsync(args.cacheUri);
    const size = info.exists ? info.size ?? 0 : 0;
    const damaged = !(await isPlayable(args.cacheUri, size));
    await processStop({ ...args, recordedAt: startedAt, durationSeconds: 0, settings, damaged });
  } catch (e: any) {
    logEvent(`interrupted take not saved: ${String(e?.message ?? e)}`);
  }
}

/**
 * One sync at a time: launch, foreground and sign-in each wait for the one
 * running, so two of them never upload or migrate side by side. A kind
 * already waiting is not queued a second time.
 */
let syncChain: Promise<void> = Promise.resolve();
const waitingSyncs = new Set<string>();
function queueSync(kind: string, job: () => Promise<void>): void {
  if (waitingSyncs.has(kind)) return;
  waitingSyncs.add(kind);
  syncChain = syncChain
    .then(() => { waitingSyncs.delete(kind); return job(); })
    .catch((e) => { logEvent(`${kind} sync failed ${String(e?.message ?? e)}`); });
}

export default function App() {
  // Explicitly load the icon font — under the New Architecture @expo/vector-icons
  // doesn't always auto-register it, which shows icons as blank squares.
  const [fontReady, setFontReady] = useState(false);
  // Nothing renders (so nothing records, lists or uploads) until the phase
  // is known and, under canonical, the local layout move is complete.
  const [storageReady, setStorageReady] = useState(false);
  const [storageMsg, setStorageMsg] = useState("Preparing…");
  useEffect(() => {
    Font.loadAsync(Ionicons.font).finally(() => setFontReady(true));
  }, []);

  useEffect(() => {
    // capture uncaught JS errors into the debug log
    const g: any = global;
    if (g.ErrorUtils?.setGlobalHandler) {
      const prev = g.ErrorUtils.getGlobalHandler?.();
      g.ErrorUtils.setGlobalHandler((e: any, fatal?: boolean) => {
        logEvent(`FATAL(${fatal}) ${e?.message}\n${String(e?.stack).slice(0, 600)}`);
        prev?.(e, fatal);
      });
    }
    logEvent("app launch");
    initNotifications();
    // Lets Android finish a stopped recording's upload without the app being
    // opened: a take stopped on cellular used to wait days for a launch.
    registerUploadTask();
    watchAuth();
    queueSync("launch", () => getSettings().then(async (s) => {
      // Auth restores from storage asynchronously — without this the recovery
      // jobs below all read "signed out" and take their offline path, which
      // re-transcribes on-device what the backend already did in the cloud.
      await authReady();
      if (await isCanonical()) {
        // Storage migration done on the server: move local files to the
        // id-keyed layout first (journaled; nothing else runs until it is
        // complete), then sync through the document listener.
        setStorageMsg("Moving recordings to the new layout…");
        const ok = await runLocalMigration().catch((e) => { logEvent(`local migration failed ${String(e?.message ?? e)}`); return false; });
        if (!ok) { setStorageMsg("Some recordings could not be moved. Export the log from Settings."); return; }
        setStorageReady(true);
        savePendingTake(s);
        startListener();
        await flushUploads(await canUploadNow(s)).catch(() => {});
        await replayOutbox().catch(() => {});
        retryPendingMerges(s);
        pullTranscripts();
        try { await uploadDebugLog(await getLogText()); } catch {}
        return;
      }
      setStorageReady(true);
      savePendingTake(s);
      // Edits made offline go first, then the Mac's newer edits come down.
      await replayOutbox().catch(() => {});
      await reconcileFromCloud().catch(() => {});
      flushPendingUploads(s);
      retryPendingMerges(s); // recover any live recording whose merge didn't finish
      pullCloudTranscripts(s); // collect transcripts the backend finished while closed
      retryPendingTranscriptions(s); // offline fallback: finish on-device transcriptions
      try {
        await uploadDebugLog(await getLogText()); // make latest logs pullable
      } catch {}
    }));

    // The foreground and sign-in sync. Sign-in also finishes merges and
    // pushes the log, as a launch does: nothing else would until the next one.
    const resync = (full: boolean) => getSettings().then(async (s) => {
      await authReady();
      if (await isCanonical()) {
        // Discovered after a legacy start: close the UI again while the
        // local move runs, so nothing writes the old layout meanwhile.
        if (!(await detectLayout())) {
          // Closing the UI unmounts the record screen, which would end a
          // running take. The move waits for the next foreground instead.
          if (isRecordingInProgress()) return;
          setStorageReady(false);
        }
        if (!(await runLocalMigration().catch(() => false))) { setStorageMsg("Some recordings could not be moved. Export the log from Settings."); return; }
        setStorageReady(true);
        startListener();
        await flushUploads(await canUploadNow(s)).catch(() => {});
        await replayOutbox().catch(() => {});
        if (full) retryPendingMerges(s);
        pullTranscripts();
      } else {
        await replayOutbox().catch(() => {});
        await reconcileFromCloud().catch(() => {});
        flushPendingUploads(s);
        if (full) retryPendingMerges(s);
        pullCloudTranscripts(s);
        retryPendingTranscriptions(s);
      }
      if (full) { try { await uploadDebugLog(await getLogText()); } catch {} }
    });

    // A sign-in mid-session used to sync nothing until the next launch or
    // foreground: a take recorded signed out stayed "upload pending". The
    // listener is per uid, so it restarts for the account now signed in.
    const offIn = onSignedIn(() => { stopListener(); queueSync("sign-in", () => resync(true)); });
    const offOut = onSignedOut(() => stopListener());

    // Also recover on every foreground — a transcription killed in the
    // background otherwise stays stuck until the next cold launch.
    const sub = AppState.addEventListener("change", (next) => {
      if (next === "active") queueSync("foreground", () => resync(false));
    });
    return () => { sub.remove(); offIn(); offOut(); };
  }, []);

  if (!fontReady) return null;
  if (!storageReady) {
    return (
      <View style={{ flex: 1, backgroundColor: "#0f1115", alignItems: "center", justifyContent: "center", padding: 24 }}>
        <Text style={{ color: "#9ca3af", textAlign: "center" }}>{storageMsg}</Text>
      </View>
    );
  }

  return (
    <SafeAreaProvider>
      <StatusBar style="light" />
      <ErrorBoundary>
      <NavigationContainer theme={DarkTheme}>
        <Stack.Navigator
          screenOptions={{
            headerStyle: { backgroundColor: "#0f1115" },
            headerTintColor: "#fff",
          }}
        >
          <Stack.Screen
            name="Tabs"
            component={Tabs}
            options={{ headerShown: false }}
          />
          <Stack.Screen
            name="Detail"
            component={RecordingDetailScreen}
            options={{ title: "Recording" }}
          />
          <Stack.Screen
            name="Login"
            component={LoginScreen}
            options={{ headerShown: false, presentation: "modal" }}
          />
          <Stack.Screen
            name="ApiKeys"
            component={ApiKeysScreen}
            options={{ title: "API access" }}
          />
          <Stack.Screen
            name="VoiceEnroll"
            component={VoiceEnrollScreen}
            options={{ title: "Your voice" }}
          />
        </Stack.Navigator>
      </NavigationContainer>
      </ErrorBoundary>
    </SafeAreaProvider>
  );
}
