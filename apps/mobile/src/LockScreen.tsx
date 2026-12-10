import { useEffect } from "react";
import { Image, Pressable, Text, View } from "react-native";
import * as LocalAuthentication from "expo-local-authentication";
import { t } from "./strings";
import { s } from "./theme";

/** Covers SampMail until the phone's owner unlocks it (biometrics, or the phone's passcode as fallback). */
export function LockScreen({ onUnlocked }: { onUnlocked: () => void }) {
  const ask = async () => { const r = await LocalAuthentication.authenticateAsync({ promptMessage: t("unlockReason") }); if (r.success) onUnlocked(); };
  useEffect(() => { void ask(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <View style={[s.screen, s.center, { position: "absolute", inset: 0, alignItems: "center", gap: 18 }]}>
      <Image source={require("../assets/icon.png")} style={{ width: 72, height: 72, borderRadius: 20 }} accessibilityIgnoresInvertColors />
      <Text style={s.h1} accessibilityRole="header">{t("locked")}</Text>
      <Pressable style={[s.button, { paddingHorizontal: 32 }]} onPress={() => void ask()} accessibilityRole="button"><Text style={s.buttonText}>{t("unlock")}</Text></Pressable>
    </View>
  );
}
