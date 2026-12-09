/**
 * Browser test of the module mailer screens against a running Core API (see live-flow.mjs for setup):
 * create module → API key shown once → OTP template with preview → test send → message log and timeline →
 * pause/resume → suppression list.
 * The sending domain must be verified; build environments without DNS can pass DATABASE_URL and the test marks
 * its own fresh domain as verified directly (test shortcut only).
 *   WEB_URL=http://127.0.0.1:8766/ DATABASE_URL=postgres://… node e2e/live-modules.mjs
 */
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const OUT = process.env.SHOTS_DIR ?? "e2e-shots";
mkdirSync(OUT, { recursive: true });

const RUN = Date.now();
const DOMAIN = `mfr${RUN}.example`;
const base = process.env.WEB_URL ?? "http://127.0.0.1:8766/";
const b = await chromium.launch({ args: ["--no-sandbox"] });
const p = await (await b.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
const errs = []; p.on("pageerror", (e) => errs.push(e.message)); p.on("console", (m) => { if (m.type() === "error") errs.push(m.text()); });
const shot = async (n) => { await p.waitForTimeout(700); return p.screenshot({ path: `${OUT}/${n}.png` }); };

await p.goto(base); await p.waitForSelector("text=Sign in");
await p.evaluate(() => localStorage.setItem("sampmail.prefs.v1", JSON.stringify({ mode: "expert" })));
await p.click("text=New to SampMail? Create an account");
await p.fill("#name", "Kunal"); await p.fill("#email", `kunal+${RUN}@frequentresearch.example`); await p.fill("#password", "a long enough passphrase");
await p.click("button[type=submit]"); await p.waitForSelector("text=Set up your organisation");
await p.fill("#org", `Frequent Research ${RUN}`); await p.click("button[type=submit]"); await p.waitForSelector("text=Frequent Research >> nth=0");
await p.goto(base + "#domains"); await p.fill("#new-domain", DOMAIN); await p.click("text=Add domain"); await p.waitForSelector("text=Ownership not proved");

await p.goto(base + "#transactional"); await p.waitForSelector("text=No modules yet");
await p.click("text=New module");
await p.fill("#nm-name", "MyFrequentRewards OTP"); await p.fill("#nm-from", `verify@${DOMAIN}`); await p.fill("#nm-fromname", "My Frequent Rewards");
await p.click("text=Create module"); await p.waitForSelector("text=Prove you own");  // unverified domain is refused
await shot("m1-unverified-refused");

if (process.env.DATABASE_URL) {
  const pg = require("pg"); const c = new pg.Client({ connectionString: process.env.DATABASE_URL }); await c.connect();
  await c.query("UPDATE domains SET verified_at = now() WHERE name = $1", [DOMAIN]); await c.end();
}
await p.click("text=Create module"); await p.waitForSelector("text=Sending >> nth=0"); await p.waitForSelector("text=Sending by SMTP"); await shot("m2-module-created");

await p.click("role=tab[name='API keys']"); await p.fill("#key-name", "MFR production"); await p.click("text=Create key");
await p.waitForSelector("text=New API key"); const key = await p.locator("code.mono").first().innerText();
if (!key.startsWith("smk_")) throw new Error("no key shown");
await shot("m3-key-once"); await p.click("text=I've stored it safely"); await p.waitForSelector("text=Active");

await p.click("role=tab[name='Templates']"); await p.click("text=New template"); await p.fill("#tp-slug", "otp");
await p.click("text=Save template"); await shot("m4a-after-save"); await p.waitForSelector("text=otp · Code");
await p.fill("#pv-code", "482913"); await p.fill("#pv-name", "<b>Anita</b>"); await p.click("text=Preview saved template");
await p.waitForSelector("text=Subject: Your code is 482913"); await shot("m4-template-preview");

await p.click("role=tab[name='Send a test']"); await p.fill("#ts-to", "tester@example.net"); await p.fill("#ts-code", "111222"); await p.fill("#ts-name", "Tester");
await p.click("text=Send test"); await p.waitForSelector("text=The message log shows");
await p.waitForTimeout(Number(process.env.WORKER_WAIT_MS ?? 3000));
await p.click("role=tab[name='Message log']"); await p.waitForSelector("text=tester@example.net");
await p.click("text=tester@example.net"); await p.waitForSelector("role=region[name='Message details']"); await shot("m5-message-log");

await p.click("role=tab[name='Overview']"); await p.click("text=Pause sending"); await p.waitForSelector("text=Resume sending");
await p.click("text=Resume sending"); await p.waitForSelector("text=Pause sending");

await p.click("role=tab[name='Suppression list']"); await p.fill("#sp-add", "gone@example.net"); await p.press("#sp-add", "Enter");
await p.waitForSelector("td:has-text('gone@example.net')"); await shot("m6-suppressions");
await p.click("role=button[name='Remove gone@example.net']"); await p.waitForSelector("text=Nothing suppressed.");

const unexpected = errs.filter((e) => !/status of 4\d\d/.test(e));
console.log(JSON.stringify({ unexpectedErrors: unexpected }));
if (unexpected.length) process.exitCode = 1;
await b.close();
