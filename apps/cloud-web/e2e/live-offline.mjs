/**
 * Browser test of the installable app and offline reading against the real stack: the manifest and service worker,
 * keeping mail on the device (opt-in), then the network cut: the app still opens, says it's offline, and shows the
 * kept mail. Closing the mailbox deletes what was kept.
 *   WEB_URL=… DATABASE_URL=… IMAP_PORT=… node e2e/live-offline.mjs
 */
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const OUT = process.env.SHOTS_DIR ?? "e2e-shots";
mkdirSync(OUT, { recursive: true });
const RUN = Date.now(), DOMAIN = `fr${RUN}.example`, ADDRESS = `anita@${DOMAIN}`, PW = "anita mailbox passphrase";
const base = process.env.WEB_URL ?? "http://127.0.0.1:8766/";
if (!process.env.DATABASE_URL || !process.env.IMAP_PORT) throw new Error("set DATABASE_URL and IMAP_PORT");
const fail = (m) => { throw new Error(m); };

const b = await chromium.launch({ args: ["--no-sandbox"] });
const ctx = await b.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
const p = await ctx.newPage();
const errs = []; p.on("pageerror", (e) => errs.push(e.message)); p.on("console", (m) => { if (m.type() === "error") errs.push(m.text()); });
const shot = async (n) => { await p.waitForTimeout(600); return p.screenshot({ path: `${OUT}/${n}.png` }); };
const pg = require("pg"); const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();

await p.goto(base); await p.click("text=New to SampMail? Create an account");
await p.fill("#name", "Anita Rao"); await p.fill("#email", `kunal+${RUN}@fr.example`); await p.fill("#password", "a long enough passphrase");
await p.click("button[type=submit]"); await p.waitForSelector("text=Set up your organisation");
await p.fill("#org", `Frequent Research ${RUN}`); await p.click("button[type=submit]"); await p.waitForSelector("text=Sign out");
await p.goto(base + "#domains"); await p.fill("#new-domain", DOMAIN); await p.click("text=Add domain"); await p.waitForSelector("text=Ownership not proved");
await db.query("UPDATE domains SET verified_at = now() WHERE name = $1", [DOMAIN]);
await p.goto(base + "#accounts"); await p.waitForSelector("text=New mailbox");
for (const [n, l] of [["Anita Rao", "anita"]]) {
  await p.click("text=New mailbox"); await p.fill("#mb-name", n); await p.fill("#mb-local", l); await p.check("text=I'll type one");
  await p.fill("#mb-pw", PW); await p.click("text=Create mailbox"); await p.waitForSelector(`text=${l}@${DOMAIN} created.`);
}
await p.goto(base + "#inbox");
await p.fill("#wm-address", ADDRESS); await p.fill("#wm-password", PW); await p.click("text=Open mailbox");
await p.waitForSelector("role=navigation[name=Folders]");

const { ImapFlow } = require("imapflow");
const c = new ImapFlow({ host: "127.0.0.1", port: Number(process.env.IMAP_PORT), secure: false, auth: { user: ADDRESS, pass: PW }, logger: false });
await c.connect();
await c.append("INBOX", `From: Meena <meena@client.example>\r\nTo: ${ADDRESS}\r\nSubject: Panel schedule for Pune\r\nDate: ${new Date().toUTCString()}\r\n\r\nWe start at 9:30 on Monday in Pune.\r\n`, []);
await c.logout();

// The app is installable: manifest with icons, and a service worker in control.
const manifest = await p.evaluate(async () => { const l = document.querySelector("link[rel=manifest]"); const r = await fetch(l.href); return r.json(); });
if (manifest.display !== "standalone" || !manifest.icons.some((i) => i.sizes === "512x512")) fail("manifest");
for (const i of manifest.icons) if ((await p.evaluate(async (s) => (await fetch(s)).status, new URL(i.src, base).href)) !== 200) fail("icon " + i.src);
await p.evaluate(() => navigator.serviceWorker.ready);
if (!(await p.evaluate(() => !!navigator.serviceWorker.controller))) { await p.reload(); await p.waitForSelector("role=navigation[name=Folders]"); }

// Turn on offline reading, then open the message so it's kept.
await p.click("role=button[name='Mail settings']"); await p.click("role=tab[name='This device']");
await p.click("role=switch[name='Keep mail on this device']"); await p.waitForSelector("text=kept on this device for reading offline");
await shot("off1-device");
await p.click("role=button[name='Back to mail']");
await p.click("text=Panel schedule for Pune"); await p.waitForSelector("text=We start at 9:30");

// The service worker keeps the app's files only, never an API answer, also when the API shares the app's address.
const kept = await p.evaluate(async () => (await Promise.all((await caches.keys()).map(async (k) => (await (await caches.open(k)).keys()).map((r) => new URL(r.url).pathname)))).flat());
const leaked = kept.filter((x) => /^\/(v1|dav|\.well-known|health|metrics)(\/|$)/.test(x));
if (leaked.length) fail(`API answers in the service worker's cache: ${leaked.join(", ")}`);

// No network: the app still opens from the service worker and shows the kept mail.
await ctx.setOffline(true);
await p.reload(); await p.waitForSelector("text=You're offline.");
await p.waitForSelector("role=navigation[name=Folders]");
await p.waitForSelector("text=Showing mail saved on this device");
await p.click("text=Panel schedule for Pune"); await p.waitForSelector("text=We start at 9:30");
await shot("off2-offline");

// Back online: the banner goes, and closing the mailbox deletes what was kept.
await ctx.setOffline(false);
await p.waitForFunction(() => !document.body.innerText.includes("You're offline."));
await p.click("role=button[name='Close mailbox']"); await p.waitForSelector("#wm-address");
const left = await p.evaluate(() => new Promise((res) => { const r = indexedDB.open("sampmail-offline", 1); r.onsuccess = () => { const t = r.result.transaction("responses", "readonly").objectStore("responses").count(); t.onsuccess = () => res(t.result); }; r.onerror = () => res(-1); }));
if (left !== 0) fail(`kept mail should be deleted on close, ${left} left`);

await db.end();
const unexpected = errs.filter((e) => !/status of 4\d\d|ERR_INTERNET_DISCONNECTED|Failed to fetch|net::ERR/.test(e));
await b.close();
if (unexpected.length) fail("console errors: " + unexpected.join(" | "));
console.log("live offline flow OK");
