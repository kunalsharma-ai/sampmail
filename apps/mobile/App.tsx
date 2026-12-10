import { useCallback, useEffect, useRef, useState } from "react";
import { AppState, StatusBar, View } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import * as Linking from "expo-linking";
import Constants from "expo-constants";
import { LockScreen } from "./src/LockScreen";
import { MailScreen, type MailScreenHandle } from "./src/MailScreen";
import { ServerScreen } from "./src/ServerScreen";
import { SettingsSheet } from "./src/SettingsSheet";
import { shouldLock } from "./src/logic";
import { loadPrefs, savePrefs, type AppPrefs } from "./src/storage";
import { s } from "./src/theme";

/** Server address built in for this deployment (app.config: extra.defaultServer, from SAMPMAIL_WEB_URL). */
const SUGGESTED = (Constants.expoConfig?.extra?.defaultServer as string | undefined) || null;

export default function App() {
  const [prefs, setPrefs] = useState<AppPrefs | null>(null);
  const [picking, setPicking] = useState(false);
  const [settings, setSettings] = useState(false);
  const [locked, setLocked] = useState(false);
  const mail = useRef<MailScreenHandle>(null);
  const backgroundSince = useRef<number | null>(null);

  useEffect(() => { void loadPrefs().then((p) => { setPrefs(p); if (p.lock) setLocked(true); }); }, []);
  const update = useCallback((p: AppPrefs) => { setPrefs(p); void savePrefs(p); }, []);

  // App lock: ask again after a minute in the background.
  useEffect(() => {
    const sub = AppState.addEventListener("change", (st) => {
      if (st === "background") backgroundSince.current = Date.now();
      if (st === "active") { if (prefs && shouldLock(prefs.lock, backgroundSince.current, Date.now())) setLocked(true); backgroundSince.current = null; }
    });
    return () => sub.remove();
  }, [prefs]);

  // mailto: links from other apps (Android: SampMail can be the default mail app).
  useEffect(() => {
    const handle = (url: string | null) => { if (url && /^mailto:/i.test(url)) mail.current?.openMailto(url); };
    void Linking.getInitialURL().then(handle);
    const sub = Linking.addEventListener("url", (e) => handle(e.url));
    return () => sub.remove();
  }, [prefs?.server]);

  if (!prefs) return <View style={s.screen} />;
  return (
    <SafeAreaProvider>
      <StatusBar barStyle="light-content" />
      <SafeAreaView style={s.screen} edges={["top", "left", "right"]}>
        {!prefs.server || picking
          ? <ServerScreen current={prefs.server} suggested={SUGGESTED} onPick={(server) => { update({ ...prefs, server }); setPicking(false); }} onCancel={prefs.server ? () => setPicking(false) : undefined} />
          : <MailScreen key={prefs.server} ref={mail} server={prefs.server} onSettings={() => setSettings(true)} onChangeServer={() => setPicking(true)} />}
        {prefs.server && <SettingsSheet visible={settings} server={prefs.server} lock={prefs.lock} onLock={(lock) => update({ ...prefs, lock })} onChangeServer={() => { setSettings(false); setPicking(true); }} onClose={() => setSettings(false)} />}
        {locked && <LockScreen onUnlocked={() => setLocked(false)} />}
      </SafeAreaView>
    </SafeAreaProvider>
  );
}
