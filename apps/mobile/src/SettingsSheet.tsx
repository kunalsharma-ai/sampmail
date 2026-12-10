import { useEffect, useState } from "react";
import { Modal, Pressable, Switch, Text, View } from "react-native";
import * as LocalAuthentication from "expo-local-authentication";
import Constants from "expo-constants";
import { t } from "./strings";
import { C, s } from "./theme";

/** The app's own settings: which server, and App lock. Opened from SampMail's Settings screen. */
export function SettingsSheet({ visible, server, lock, onLock, onChangeServer, onClose }: { visible: boolean; server: string; lock: boolean; onLock: (v: boolean) => void; onChangeServer: () => void; onClose: () => void }) {
  const [canLock, setCanLock] = useState(true);
  useEffect(() => { if (visible) void Promise.all([LocalAuthentication.hasHardwareAsync(), LocalAuthentication.getEnrolledLevelAsync()]).then(([hw, level]) => setCanLock(hw || level !== LocalAuthentication.SecurityLevel.NONE)); }, [visible]);
  const toggle = async (v: boolean) => {
    if (v) { const r = await LocalAuthentication.authenticateAsync({ promptMessage: t("unlockReason") }); if (!r.success) return; }
    onLock(v);
  };
  return (
    <Modal visible={visible} animationType="slide" transparent onRequestClose={onClose}>
      <View style={{ flex: 1, justifyContent: "flex-end", backgroundColor: "rgba(0,0,0,0.5)" }}>
        <View style={[s.card, { borderBottomLeftRadius: 0, borderBottomRightRadius: 0, paddingBottom: 36 }]}>
          <Text style={s.h1} accessibilityRole="header">{t("settings")}</Text>
          <Text style={s.label}>{t("server")}</Text>
          <Text style={s.p} selectable>{server}</Text>
          <Pressable style={s.ghost} onPress={onChangeServer} accessibilityRole="button"><Text style={s.ghostText}>{t("change")}</Text></Pressable>
          <View style={[s.row, { marginTop: 6 }]}>
            <View style={{ flex: 1 }}><Text style={s.label}>{t("lock")}</Text><Text style={s.faint}>{canLock ? t("lockHint") : t("lockUnavailable")}</Text></View>
            <Switch value={lock} onValueChange={(v) => void toggle(v)} disabled={!canLock && !lock} trackColor={{ true: C.mint, false: C.line }} accessibilityLabel={t("lock")} />
          </View>
          <Pressable style={s.button} onPress={onClose} accessibilityRole="button"><Text style={s.buttonText}>{t("done")}</Text></Pressable>
          <Text style={[s.faint, { textAlign: "center" }]}>{t("version", { v: Constants.expoConfig?.version ?? "" })}</Text>
        </View>
      </View>
    </Modal>
  );
}
