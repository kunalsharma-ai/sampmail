import type { ExpoConfig } from "expo/config";

/**
 * SampMail for Android and iOS. The app shows a SampMail server's own web app, so one build works with any server;
 * SAMPMAIL_WEB_URL (optional, at build time) pre-fills the server so people at that deployment only tap "Open".
 */
const config: ExpoConfig = {
  name: "SampMail",
  slug: "sampmail",
  scheme: "sampmail",
  version: process.env.SAMPMAIL_APP_VERSION || "0.1.0",
  orientation: "default",
  icon: "./assets/icon.png",
  userInterfaceStyle: "dark",
  backgroundColor: "#080C18",
  ios: {
    bundleIdentifier: "com.frequentresearch.sampmail",
    supportsTablet: true,
    buildNumber: process.env.SAMPMAIL_BUILD_NUMBER || "1",
    infoPlist: {
      NSFaceIDUsageDescription: "SampMail uses Face ID to unlock the app when App lock is on.",
      ITSAppUsesNonExemptEncryption: false,
      // Lets people pick SampMail as their mail app once Apple grants the default-mail-app entitlement (see docs/apps/mobile.md).
      LSApplicationQueriesSchemes: ["mailto"],
    },
  },
  android: {
    package: "com.frequentresearch.sampmail",
    versionCode: Number(process.env.SAMPMAIL_BUILD_NUMBER || 1),
    adaptiveIcon: {
      backgroundColor: "#315CF5",
      foregroundImage: "./assets/android-icon-foreground.png",
      backgroundImage: "./assets/android-icon-background.png",
      monochromeImage: "./assets/android-icon-monochrome.png",
    },
    permissions: ["USE_BIOMETRIC", "USE_FINGERPRINT"],
    blockedPermissions: ["android.permission.RECORD_AUDIO", "android.permission.SYSTEM_ALERT_WINDOW"],
    predictiveBackGestureEnabled: false,
    // "Send email" links in other apps can open SampMail's composer.
    intentFilters: [
      { action: "SENDTO", data: [{ scheme: "mailto" }], category: ["DEFAULT"] },
      { action: "VIEW", data: [{ scheme: "mailto" }], category: ["DEFAULT", "BROWSABLE"] },
    ],
  },
  web: { favicon: "./assets/favicon.png" },
  plugins: [
    "expo-sharing",
    ["expo-splash-screen", { image: "./assets/splash-icon.png", imageWidth: 160, resizeMode: "contain", backgroundColor: "#080C18" }],
    ["expo-local-authentication", { faceIDPermission: "SampMail uses Face ID to unlock the app when App lock is on." }],
  ],
  extra: { defaultServer: process.env.SAMPMAIL_WEB_URL || "" },
};

export default config;
