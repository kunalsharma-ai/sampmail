/**
 * Browser test of passkeys with Chromium's virtual authenticator (a software security key with a screen lock, the way
 * DevTools emulates one): add a passkey in Settings, sign out, sign in with it and no password, use it instead of the
 * authenticator code, and remove it. Runs on http://localhost (passkeys need a name, not an IP address), so the API's
 * CORS_ORIGINS must include http://localhost:8766.
 *   WEB_URL=http://localhost:8766/ API_URL=http://127.0.0.1:4100 DATABASE_URL=… node e2e/live-passkeys.mjs
 */
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const OUT = process.env.SHOTS_DIR ?? "e2e-shots";
mkdirSync(OUT, { recursive: true });
const RUN = Date.now(), EMAIL = `nisha+${RUN}@pk.example`;
const base = (process.env.WEB_URL ?? "http://localhost:8766/").replace("127.0.0.1", "localhost");
if (!process.env.DATABASE_URL) throw new Error("set DATABASE_URL");
const fail = (m) => { throw new Error(m); };
const pg = require("pg"); const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
// A reseller test may have left localhost as a reseller's brand address, which replaces self sign-up with an invitation note.
await db.query("UPDATE resellers SET portal_host = NULL WHERE portal_host = 'localhost'");

const b = await chromium.launch({ args: ["--no-sandbox"] });
const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } });
const p = await ctx.newPage();
const errs = []; p.on("pageerror", (e) => errs.push(e.message)); p.on("console", (m) => { if (m.type() === "error" && !/status of 4\d\d/.test(m.text())) errs.push(m.text()); });
p.on("dialog", (d) => void d.accept());
const shot = async (n) => { await p.waitForTimeout(600); return p.screenshot({ path: `${OUT}/${n}.png` }); };
const cdp = await ctx.newCDPSession(p);
await cdp.send("WebAuthn.enable");
const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });

await p.goto(base); await p.click("text=New to SampMail? Create an account");
await p.fill("#name", "Nisha Rao"); await p.fill("#email", EMAIL); await p.fill("#password", "a long enough passphrase");
await p.click("button[type=submit]"); await p.waitForSelector("text=Set up your organisation");
await p.fill("#org", `Passkey Co ${RUN}`); await p.click("button[type=submit]"); await p.waitForSelector("text=Sign out");

// Add a passkey.
await p.goto(base + "#settings"); await p.waitForSelector("h2:has-text('Passkeys')");
await p.fill("#pk-name", "Work laptop"); await p.click("button:has-text('Add a passkey')");
await p.waitForSelector("text=Passkey added.");
await p.waitForSelector("text=For localhost");
const creds = (await cdp.send("WebAuthn.getCredentials", { authenticatorId })).credentials;
if (creds.length !== 1 || !creds[0].isResidentCredential) fail("the authenticator should hold one discoverable passkey");
await p.locator("h2:has-text('Passkeys')").scrollIntoViewIfNeeded();
await shot("01-passkey-added");

// Sign out, then sign in with only the passkey.
await p.click("text=Sign out"); await p.waitForSelector("text=Sign in with a passkey");
await shot("02-sign-in");
await p.click("text=Sign in with a passkey"); await p.waitForSelector("text=Sign out");
const s = (await db.query("SELECT s.auth_method FROM sessions s JOIN users u ON u.id = s.user_id WHERE u.email = $1 ORDER BY s.created_at DESC LIMIT 1", [EMAIL])).rows[0];
if (s.auth_method !== "passkey") fail("session should be a passkey session");

// With an authenticator app on, a password sign-in can finish with the passkey instead of the code.
await db.query("UPDATE users SET totp_enabled = true WHERE email = $1", [EMAIL]);
await p.click("text=Sign out"); await p.fill("#email", EMAIL); await p.fill("#password", "a long enough passphrase"); await p.click("button[type=submit]:has-text('Sign in')");
await p.waitForSelector("text=Enter your code"); await p.waitForSelector("text=Use a passkey instead");
await shot("03-mfa-step");
await p.click("text=Use a passkey instead"); await p.waitForSelector("text=Sign out");
await db.query("UPDATE users SET totp_enabled = false WHERE email = $1", [EMAIL]);

// A cancelled request is explained, not silent.
await cdp.send("WebAuthn.setUserVerified", { authenticatorId, isUserVerified: false });
await p.click("text=Sign out"); await p.click("text=Sign in with a passkey");
await p.waitForSelector("text=/passkey wasn't accepted|cancelled or timed out/");
await cdp.send("WebAuthn.setUserVerified", { authenticatorId, isUserVerified: true });
await p.click("text=Sign in with a passkey"); await p.waitForSelector("text=Sign out");

// Remove it; it no longer signs in.
await p.goto(base + "#settings"); await p.click("button[aria-label='Remove passkey Work laptop']"); await p.waitForSelector("text=Passkey removed.");
await p.click("text=Sign out"); await p.click("text=Sign in with a passkey"); await p.waitForSelector("text=That passkey wasn't accepted");

await db.end();
if (errs.length) fail("page errors: " + errs.join(" | "));
await b.close();
console.log("live passkeys: ok");
