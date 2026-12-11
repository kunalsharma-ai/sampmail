# SampMail desktop app (Windows, macOS, Linux)

`apps/desktop` is a [Tauri 2](https://tauri.app) app: a native window (WebView2 on Windows, WebKit on macOS and
Linux) that opens the person's SampMail server. The same installer works with SampMail Cloud and with any company's
SampMail Core server.

## What it does

- **First run**: a bundled page asks for the server address (the one people open in a browser, e.g.
  `https://mail.frequentresearch.com`), checks it answers, and remembers it. A build can carry a default
  (`SAMPMAIL_WEB_URL`), so for SampMail Cloud people just press *Open SampMail*. **Server → Change server…** changes it.
- **The server's own pages run unchanged**, so sign-in, MFA, SSO (Microsoft, Google, Okta…), passkeys, the offline
  mail cache and translations behave exactly as on the web. Those pages get no access to app commands.
- **mailto: links**: SampMail registers as a mail app. Clicking an email link anywhere (or inside SampMail) opens My
  Email with a new message filled in (to, cc, bcc, subject, body). Pick SampMail as the default mail app in the
  system settings to send all mailto: links to it.
- Links to other websites open in the default browser; only one SampMail window runs (a second launch focuses it);
  window size and position are remembered.
- The web app knows it's inside the app (`window.SampMailApp.platform === "desktop"`), so it doesn't offer
  "Install SampMail as an app".

## Building

Needs Node 22, Rust (stable) and, on Linux, `libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf`.

```sh
cd apps/desktop
npm ci                                                         # the desktop app has its own package-lock.json
SAMPMAIL_WEB_URL=https://mail.example.com npx tauri build      # installers in src-tauri/target/release/bundle/
npx tauri dev                                                  # run while developing
cargo test --manifest-path src-tauri/Cargo.toml                # address checks
```

Installers: Windows `.exe` (NSIS, per-user) and `.msi`; macOS `.app` and `.dmg` (universal, Apple silicon + Intel);
Linux `.deb`, `.rpm` and `.AppImage`.

GitHub Actions (`.github/workflows/apps.yml`) builds all three systems when `apps/desktop` changes, when a `v*` tag is
pushed, or by hand (**Actions → Apps → Run workflow**, optionally with the default server address). The installers are
on the run page under *Artifacts*. Set the repository variable `SAMPMAIL_WEB_URL` to build the Cloud address in.

## Signing and publishing (needs Frequent Research's own accounts)

Unsigned installers work, but Windows SmartScreen and macOS Gatekeeper warn people. Before giving the app out:

**macOS** (Apple Developer Program, US$99/year, enrolled as the company):
1. Create a *Developer ID Application* certificate in Xcode or developer.apple.com, export it as `.p12`.
2. Add repository secrets: `APPLE_CERTIFICATE` (the .p12, base64), `APPLE_CERTIFICATE_PASSWORD`,
   `APPLE_SIGNING_IDENTITY` (e.g. `Developer ID Application: Frequent Research Fieldwork Solutions Pvt Ltd (TEAMID)`),
   and for notarisation `APPLE_ID`, `APPLE_PASSWORD` (an app-specific password) and `APPLE_TEAM_ID`.
3. Run the workflow: Tauri signs and notarises the `.app`/`.dmg`. Distribute the `.dmg` from the website. (The Mac App
   Store isn't needed and would require sandboxing changes.)

**Windows** (an OV or EV code-signing certificate from a CA such as DigiCert, Sectigo or SSL.com; EV certificates
live on a hardware token or cloud HSM):
1. Follow https://tauri.app/distribute/sign/windows/ — set `bundle.windows.certificateThumbprint` (certificate in the
   machine store) or `bundle.windows.signCommand` (cloud signing such as Azure Trusted Signing or SSL.com eSigner) in
   `src-tauri/tauri.conf.json`.
2. Optionally publish to winget (`wingetcreate new <installer URL>`) and the Microsoft Store (MSI/EXE listing in
   Partner Center, free for companies since 2024).

**Linux**: publish the `.deb`/`.rpm`/`.AppImage` on the website; optionally a Flatpak on Flathub later.

**Updates**: not automatic yet. To add them, generate an updater key (`npx tauri signer generate`), keep the private
key as a secret, add `tauri-plugin-updater` with the public key and an update feed URL on SampMail's own website, and
publish signed update files from the workflow.

## Server settings

Nothing extra: the app opens the server's normal web address, so no extra `CORS_ORIGINS` entries are needed.
