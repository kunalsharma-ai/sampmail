import { useState } from "react";
import { ActivityIndicator, Image, KeyboardAvoidingView, Platform, Pressable, Text, TextInput, View } from "react-native";
import { cleanServer } from "./logic";
import { t, type Key } from "./strings";
import { C, s } from "./theme";

/** First run (and Change server): asks for the SampMail address and checks it answers. */
export function ServerScreen({ current, suggested, onPick, onCancel }: { current: string | null; suggested: string | null; onPick: (url: string) => void; onCancel?: () => void }) {
  const [value, setValue] = useState(current ?? suggested ?? "");
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const go = async () => {
    setProblem(null);
    const c = cleanServer(value);
    if (!c.ok) { setProblem(t(c.problem as Key)); return; }
    setBusy(true);
    try {
      const r = await fetch(c.url, { method: "GET", cache: "no-store" });
      if (r.status >= 500) throw new Error(String(r.status));
      onPick(c.url);
    } catch { setProblem(t("unreachable", { a: c.url })); } finally { setBusy(false); }
  };
  return (
    <KeyboardAvoidingView style={s.center} behavior={Platform.OS === "ios" ? "padding" : undefined}>
      <View style={s.card}>
        <View style={s.brand}><Image source={require("../assets/icon.png")} style={s.logo} accessibilityIgnoresInvertColors /><Text style={s.brandText}>SampMail</Text></View>
        <Text style={s.h1} accessibilityRole="header">{t("connectTitle")}</Text>
        <Text style={s.p}>{t("connectSub")}</Text>
        <Text style={s.label} nativeID="server-label">{t("address")}</Text>
        <TextInput style={s.input} value={value} onChangeText={setValue} placeholder="https://mail.yourcompany.com" placeholderTextColor={C.faint}
          autoCapitalize="none" autoCorrect={false} keyboardType="url" textContentType="URL" returnKeyType="go" onSubmitEditing={() => void go()} accessibilityLabelledBy="server-label" accessibilityLabel={t("address")} />
        {problem && <Text style={s.problem} accessibilityRole="alert">{problem}</Text>}
        <Pressable style={[s.button, busy && { opacity: 0.6 }]} onPress={() => void go()} disabled={busy} accessibilityRole="button">
          {busy ? <ActivityIndicator color="#fff" /> : <Text style={s.buttonText}>{t("open")}</Text>}
        </Pressable>
        {onCancel && current && <Pressable style={s.ghost} onPress={onCancel} accessibilityRole="button"><Text style={s.ghostText} numberOfLines={1}>{t("keep", { a: current })}</Text></Pressable>}
      </View>
    </KeyboardAvoidingView>
  );
}
