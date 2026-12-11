# SampMail mobile app (Android and iOS)

`apps/mobile` is a [React Native](https://reactnative.dev) app built with [Expo](https://expo.dev) (SDK 58). It opens
the person's SampMail server in a native web view and adds what a phone needs around it. One build works with SampMail
Cloud and with any company's SampMail Core server.

## What it does

- **First run**: the app asks for the server address (the one people open in a browser, e.g.
  `https://mail.frequentresearch.com`), checks that it answers, and remembers it. A build can carry a default
  (`SAMPMAIL_WEB_URL`), so for SampMail Cloud people just tap *Open SampMail*. Only `https://` addresses are accepted
  (plain `http://` only for `localhost` and the Android emulator's `10.0.2.2`, for testing).
- **The server's own pages run unchanged**, so sign-in, MFA, SSO (Microsoft, Google, Okta…), passkeys, translations
  and every My Email feature behave as on the web. The pages can ask the app for three things only: save a file, open
  a link in the browser, and show the app's settings. Every request is checked (`src/logic.ts`).
- **Attachments and downloads** (attachments, exported contacts and calendars, PGP and S/MIME public keys) go to the
  phone's share sheet, so people can save them to Files / Drive or send them to another app.
- **mailto: links**: on Android, SampMail offers itself for "send email" links in other apps and opens My Email with
  the message filled in (to, cc, bcc, subject, body). Links inside SampMail do the same.
- **App lock** (Settings in the app): Face ID, Touch ID, fingerprint or the phone's passcode when SampMail is opened
  after a minute away. Off by default.
- **Back button** (Android) goes back inside SampMail. Links to other websites open in the phone's browser. If the
  server can't be reached the app says so, with *Try again* and *Change server*.
- The web app knows it's inside the app (`window.SampMailApp.platform` is `"ios"` or `"android"`): it doesn't offer
  "Install SampMail as an app", and Settings shows a *SampMail app* section that opens the app's own settings.
- The app's own screens are in English, Hindi, Spanish and French, following the phone's language.

### Known limits

- **Sign-in lasts while the app is open.** Like a browser tab, SampMail keeps the session for the life of the page,
  so after the phone closes the app in the background people sign in again (a passkey makes this one tap).
- **No push notifications yet.** New mail shows when the app is opened. Push needs a notification service (Firebase
  Cloud Messaging for Android, Apple Push Notification service for iOS) and server-side IMAP IDLE watching; it is
  planned once the hosting and store accounts exist.
- **Offline**: the web app's opt-in offline mail cache works on Android. iOS only lets apps cache pages for domains
  declared in the build ("app-bound domains"), so on iPhone, mail shows once the server is reachable.

## Building

Needs Node 22. Android builds need JDK 17 and the Android SDK; iOS builds need a Mac with Xcode.

```sh
cd apps/mobile
npm ci                       # the mobile app has its own package-lock.json
npm run typecheck && npm test
npx expo start               # run on a phone with a development build, or an emulator / simulator
SAMPMAIL_WEB_URL=https://mail.example.com npx expo prebuild   # writes android/ and ios/ (not committed)
cd android && ./gradlew assembleRelease bundleRelease         # APK to install directly, AAB for Google Play
```

Environment at build time: `SAMPMAIL_WEB_URL` (default server, optional), `SAMPMAIL_APP_VERSION` (default 0.1.0),
`SAMPMAIL_BUILD_NUMBER` (Android versionCode / iOS build number; must go up with every store upload).

GitHub Actions (`.github/workflows/apps.yml`) checks and bundles the app, builds an Android APK and AAB, and builds an
iOS simulator app whenever `apps/mobile` changes, on `v*` tags, or by hand (**Actions → Apps → Run workflow**). The
files are on the run page under *Artifacts*. Without the signing secrets below, Android builds are signed with a debug
key: fine for installing on test phones, not accepted by Google Play.

## Publishing (for the developer with the store accounts)

App identity: name **SampMail**, Android package and iOS bundle ID **`com.frequentresearch.sampmail`**.

### Google Play

1. Create a Google Play Console developer account for Frequent Research (organisation account; needs a D-U-N-S
   number) and create the app *SampMail*.
2. Make an upload key once and keep it safe (losing it means asking Google to reset it):
   `keytool -genkeypair -v -keystore sampmail-upload.jks -alias sampmail -keyalg RSA -keysize 4096 -validity 10000`
3. In GitHub → Settings → Secrets and variables → Actions, add `ANDROID_KEYSTORE_BASE64` (`base64 -w0 sampmail-upload.jks`),
   `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` (`sampmail`) and `ANDROID_KEY_PASSWORD`. The workflow then signs the
   AAB and APK with it. Turn on *Play App Signing* in the console (Google keeps the final signing key).
4. Set the repository variable `SAMPMAIL_WEB_URL` to the Cloud address, run the workflow, and upload
   `app-release.aab` to an internal testing track first.
5. Store listing: screenshots (phone and 7"/10" tablet), short and full description, the privacy policy URL, the Data
   safety form (the app itself collects nothing; mail and account data are handled by the SampMail server the person
   connects to), content rating, and target audience (not for children).

### Apple App Store

1. Enrol Frequent Research in the Apple Developer Program (organisation; needs a D-U-N-S number).
2. In App Store Connect create the app with bundle ID `com.frequentresearch.sampmail`.
3. On a Mac: `npx expo prebuild --platform ios`, open `ios/SampMail.xcworkspace` in Xcode, choose the team under
   *Signing & Capabilities*, then *Product → Archive* and *Distribute App → App Store Connect*. (Alternatively Expo's
   EAS Build can sign and upload from the cloud with `eas build -p ios` + `eas submit`; that needs an Expo account.)
4. Test through TestFlight, then submit for review. Give Apple's reviewers a demo server address and a test mailbox in
   the review notes, since the app needs a SampMail account to show anything.
5. Export compliance: the app only uses standard HTTPS and the encryption built into the OS, so it is exempt
   (`ITSAppUsesNonExemptEncryption` is already set to false). PGP and S/MIME run on the server.
6. **Default mail app (optional)**: to let iPhone users pick SampMail as their default mail app, request the
   *Default Email App* entitlement from Apple (`com.apple.developer.mail-client`), then add it to the app's
   entitlements and a `mailto` URL scheme before archiving.

### After launch

- Raise `SAMPMAIL_APP_VERSION` for each release and let `SAMPMAIL_BUILD_NUMBER` (the run number) go up.
- Most changes ship without a store update, because the app shows the server's live web app. A store update is only
  needed when `apps/mobile` itself changes.
