import { useEffect, useState } from "react";
import { StyleSheet, Text, TouchableOpacity } from "react-native";
import { useNavigation } from "@react-navigation/native";
import { isFirebaseConfigured, subscribeSignedIn } from "../firebase";

/** Stays up while signed out: a signed-out phone keeps everything local. */
export default function SignedOutBanner() {
  const navigation = useNavigation<any>();
  // Unknown until auth has restored; nothing is shown before that.
  const [signedIn, setSignedIn] = useState<boolean | null>(null);
  useEffect(() => subscribeSignedIn(setSignedIn), []);
  if (!isFirebaseConfigured || signedIn !== false) return null;
  return (
    <TouchableOpacity style={styles.box} onPress={() => navigation.navigate("Login")}>
      <Text style={styles.txt}>
        Not signed in — new recordings stay on this phone and won't be transcribed with speakers until you sign in.
      </Text>
      <Text style={styles.cta}>Tap to sign in →</Text>
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  box: { backgroundColor: "#3a2f12", padding: 12, borderRadius: 8, marginTop: 12 },
  txt: { color: "#fbbf24", fontSize: 13, lineHeight: 18 },
  cta: { color: "#fbbf24", fontSize: 13, fontWeight: "700", marginTop: 6 },
});
