import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";
import { Alert, BackHandler, Linking, Platform, Pressable, Text, View } from "react-native";
import { WebView as RNWebView, type WebViewMessageEvent, type WebViewNavigation } from "react-native-webview";

// The package's class defaults its extra-props parameter to `undefined`, which makes every prop `never`.
const WebView = RNWebView as unknown as typeof RNWebView<object>;
type WebView = RNWebView<object>;
import { File, Paths } from "expo-file-system";
import * as Sharing from "expo-sharing";
import Constants from "expo-constants";
import { decideNavigation, injectedScript, mailtoScript, parseMessage } from "./logic";
import { t } from "./strings";
import { C, s } from "./theme";

export interface MailScreenHandle { openMailto: (link: string) => void }

/** SampMail itself: the server's web app in a web view, with the phone's share sheet, browser and back button. */
export const MailScreen = forwardRef<MailScreenHandle, { server: string; onSettings: () => void; onChangeServer: () => void }>(function MailScreen({ server, onSettings, onChangeServer }, ref) {
  const web = useRef<WebView>(null);
  const [canGoBack, setCanGoBack] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const pending = useRef<string | null>(null);

  useImperativeHandle(ref, () => ({
    openMailto: (link) => { if (loaded) web.current?.injectJavaScript(mailtoScript(link)); else pending.current = link; },
  }), [loaded]);

  useEffect(() => {
    if (Platform.OS !== "android") return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => { if (canGoBack) { web.current?.goBack(); return true; } return false; });
    return () => sub.remove();
  }, [canGoBack]);

  const onMessage = useCallback(async (raw: string) => {
    const m = parseMessage(raw);
    if (!m) return;
    if (m.type === "open") void Linking.openURL(m.url);
    else if (m.type === "settings") onSettings();
    else if (m.type === "save") {
      try {
        const f = new File(Paths.cache, m.name);
        if (f.exists) f.delete();
        f.create();
        f.write(m.data, { encoding: "base64" });
        await Sharing.shareAsync(f.uri, { mimeType: m.mime, dialogTitle: m.name });
      } catch { Alert.alert(t("saveFailed")); }
    }
  }, [onSettings]);

  const onShouldStart = (req: { url: string; isTopFrame?: boolean }) => {
    const d = decideNavigation(req.url);
    if (d.kind === "load") return true;
    if (d.kind === "mailto") { web.current?.injectJavaScript(mailtoScript(d.link)); return false; }
    if (d.kind === "external") void Linking.openURL(d.url).catch(() => null);
    return false;
  };

  return (
    <WebView
      ref={web}
      source={{ uri: server }}
      style={{ flex: 1, backgroundColor: C.bg }}
      containerStyle={{ backgroundColor: C.bg }}
      injectedJavaScriptBeforeContentLoaded={injectedScript(Platform.OS === "ios" ? "ios" : "android", Constants.expoConfig?.version ?? "")}
      onShouldStartLoadWithRequest={onShouldStart}
      onMessage={(e: WebViewMessageEvent) => void onMessage(e.nativeEvent.data)}
      onNavigationStateChange={(n: WebViewNavigation) => setCanGoBack(n.canGoBack)}
      onLoadEnd={() => { setLoaded(true); if (pending.current) { web.current?.injectJavaScript(mailtoScript(pending.current)); pending.current = null; } }}
      // Storage the web app relies on (offline mail cache, preferences) and sign-in pages that use cookies.
      domStorageEnabled
      javaScriptEnabled
      sharedCookiesEnabled
      thirdPartyCookiesEnabled
      allowsBackForwardNavigationGestures
      allowsInlineMediaPlayback
      pullToRefreshEnabled
      setSupportMultipleWindows={false}
      allowFileAccess={false}
      originWhitelist={["https://*", "http://*", "about:*", "data:*", "blob:*"]}
      webviewDebuggingEnabled={__DEV__}
      renderError={() => (
        <View style={[s.screen, s.center, { position: "absolute", inset: 0, gap: 14 }]}>
          <Text style={s.h1} accessibilityRole="header">{t("offline")}</Text>
          <Text style={s.p}>{t("offlineSub")}</Text>
          <Pressable style={s.button} onPress={() => web.current?.reload()} accessibilityRole="button"><Text style={s.buttonText}>{t("retry")}</Text></Pressable>
          <Pressable style={s.ghost} onPress={onChangeServer} accessibilityRole="button"><Text style={s.ghostText}>{t("change")}</Text></Pressable>
        </View>
      )}
    />
  );
});
