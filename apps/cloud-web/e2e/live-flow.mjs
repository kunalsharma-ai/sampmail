/**
 * Browser test of the live flow against a running Core API:
 * register → create organisation → add domain → DNS check → turn on MFA → sign out → sign in with a code.
 * 1. Run the API with CORS_ORIGINS set to the web origin.
 * 2. Build the web app with NEXT_PUBLIC_SAMPMAIL_API_URL and serve out/ (e.g. on http://127.0.0.1:8766).
 * 3. WEB_URL=http://127.0.0.1:8766/ node e2e/live-flow.mjs   (needs the playwright package and a Chromium)
 */
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");
import { mkdirSync } from "node:fs";
const OUT = process.env.SHOTS_DIR ?? "e2e-shots";
mkdirSync(OUT, { recursive: true });
import { createHmac } from "node:crypto";
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const dec = (s) => { let b = 0, v = 0; const o = []; for (const c of s.replace(/\s/g, "")) { v = (v << 5) | B32.indexOf(c); b += 5; if (b >= 8) { o.push((v >>> (b - 8)) & 255); b -= 8; } } return Buffer.from(o); };
const totp = (sec, off = 0) => { const m = Buffer.alloc(8); m.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000) + off)); const h = createHmac("sha1", dec(sec)).update(m).digest(); const o = h[19] & 15; return String((((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1e6).padStart(6, "0"); };

const b = await chromium.launch({ args: ["--no-sandbox"] });
const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
const p = await ctx.newPage();
const errs = []; p.on("pageerror", (e) => errs.push(e.message)); p.on("console", (m) => { if (m.type() === "error") errs.push(m.text()); });
const shot = async (n) => { await p.waitForTimeout(700); return p.screenshot({ path: `${OUT}/${n}.png` }); };
const RUN = Date.now();
const base = process.env.WEB_URL ?? "http://127.0.0.1:8766/";
await p.goto(base); await p.waitForSelector("text=Sign in");
await p.evaluate(() => localStorage.setItem("sampmail.prefs.v1", JSON.stringify({ mode: "expert" })));
await p.click("text=New to SampMail? Create an account");
await p.fill("#name", "Kunal"); await p.fill("#email", "kunal+" + RUN + "@frequentresearch.example"); await p.fill("#password", "short");
await p.click("button[type=submit]"); await p.waitForSelector("#password-err"); await shot("1-register-error");
await p.fill("#password", "a long enough passphrase"); await p.click("button[type=submit]");
await p.waitForSelector("text=Set up your organisation"); await shot("2-create-org");
await p.fill("#org", "Frequent Research " + Date.now()); await p.click("button[type=submit]");
await p.waitForSelector("text=Frequent Research >> nth=0");
await p.goto(base + "#domains"); await p.waitForSelector("text=No domains yet");
await p.fill("#new-domain", "not a domain"); await p.click("text=Add domain"); await p.waitForSelector("#add-err");
await p.fill("#new-domain", "t2o" + RUN + ".example"); await p.click("text=Add domain");
await p.waitForSelector("text=Ownership not proved");
await p.click("text=Check DNS now"); await p.waitForSelector("text=Last checked"); await p.waitForTimeout(300); await shot("3-domains-checked");
await p.goto(base + "#settings"); await p.click("text=Set up MFA"); await p.waitForSelector("img[alt^='QR code']");
const key = (await p.locator("text=Key:").locator("..").locator(".mono").innerText());
await shot("4-mfa-setup");
await p.fill("#mfa-code", "000000" === totp(key) ? "111111" : "000000"); await p.click("text=Turn on MFA"); await p.waitForSelector("#mfa-err");
await p.fill("#mfa-code", totp(key)); await p.click("text=Turn on MFA"); await p.waitForSelector("text=You enter a code from your authenticator app");
await shot("5-mfa-on");
await p.click("text=Sign out"); await p.waitForSelector("text=Welcome back.");
await p.fill("#email", "kunal+" + RUN + "@frequentresearch.example"); await p.fill("#password", "a long enough passphrase"); await p.click("button[type=submit]");
await p.waitForSelector("text=Enter your code"); await shot("6-mfa-step");
await p.fill("#code", totp(key, 1)); await p.click("text=Continue");
await p.waitForSelector("text=Frequent Research >> nth=0"); await p.goto(base + "#domains"); await p.waitForSelector("text=t2o" + RUN + ".example");
await shot("7-signed-in-again");
const m = await b.newPage({ viewport: { width: 390, height: 844 } });
await m.goto(base); await m.waitForTimeout(800); const ovf = await m.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1);
await m.screenshot({ path: `${OUT}/8-mobile-signin.png` });
const unexpected = errs.filter((e) => !/status of 4\d\d/.test(e));
console.log(JSON.stringify({ unexpectedErrors: unexpected, mobileOverflow: ovf }));
if (unexpected.length || ovf) process.exitCode = 1;
await b.close();
