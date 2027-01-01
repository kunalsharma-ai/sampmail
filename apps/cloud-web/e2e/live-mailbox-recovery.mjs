/**
 * Browser test of "forgot my mailbox password": an administrator creates a mailbox with a recovery email, the emailed
 * link confirms it, the person asks for a reset where they open their mailbox, chooses a new password from the email
 * and opens the mailbox with it; then the recovery email is changed in Mail settings.
 * Needs the same servers as live-accounts.mjs (SYSTEM_MAIL_MODULE=sampmail-ops/system, WEB_APP_URL, smtp-sink) plus
 * WEBMAIL_* pointing at a Dovecot that reads mail_users (services/core-api/test/dovecot.ts).
 *   WEB_URL=http://127.0.0.1:8766/ API_URL=http://127.0.0.1:4100 MAIL_DIR=/tmp/mail DATABASE_URL=postgres://… node e2e/live-mailbox-recovery.mjs
 */
import { createRequire } from "node:module";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const pg = require("pg");
const OUT = process.env.SHOTS_DIR ?? "e2e-shots"; mkdirSync(OUT, { recursive: true });
const WEB = process.env.WEB_URL ?? "http://127.0.0.1:8766/", API = (process.env.API_URL ?? "http://127.0.0.1:4100") + "/v1", MAIL = process.env.MAIL_DIR ?? "/tmp/mail";
const RUN = Date.now(), DOMAIN = `fr${RUN}.example`, ADDRESS = `anita@${DOMAIN}`, HOME = `anita${RUN}@personal.example`, NEW = "anita brand new passphrase";
const fail = (m) => { throw new Error(m); };
const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
const call = async (method, path, token, body) => { const r = await fetch(API + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, body: await r.json().catch(() => null) }; };
const qp = (s) => s.replace(/=\r?\n/g, "").replace(/=([0-9A-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
async function linkFor(to, kind) {
  for (let i = 0; i < 60; i++) {
    for (const f of readdirSync(MAIL).filter((f) => f.startsWith(to + ".")).sort().reverse()) {
      const m = qp(readFileSync(`${MAIL}/${f}`, "utf8")).match(new RegExp(`(https?://[^\\s"<]+#${kind}=[A-Za-z0-9_%-]+)`)); if (m) return m[1];
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  fail(`no ${kind} email for ${to}`);
}

// SampMail's own sender.
let ops = await call("POST", "/auth/register", null, { email: "ops@sampmail-ops.example", name: "Ops", password: "ops long passphrase" });
if (ops.status === 409) ops = await call("POST", "/auth/login", null, { email: "ops@sampmail-ops.example", password: "ops long passphrase" });
let opsOrg = (await call("GET", "/me", ops.body.token)).body.organisations.find((o) => o.slug === "sampmail-ops")?.id;
if (!opsOrg) opsOrg = (await call("POST", "/orgs", ops.body.token, { name: "SampMail Ops", slug: "sampmail-ops" })).body.id;
await call("POST", `/orgs/${opsOrg}/domains`, ops.body.token, { name: "sampmail-ops.example" });
await db.query("UPDATE domains SET verified_at = COALESCE(verified_at, now()) WHERE name = 'sampmail-ops.example'");
await call("POST", `/orgs/${opsOrg}/modules`, ops.body.token, { slug: "system", name: "SampMail system", fromEmail: "no-reply@sampmail-ops.example", fromName: "SampMail", hourlyLimit: 1000, dailyLimit: 10000 });

const b = await chromium.launch({ args: ["--no-sandbox"] });
const errs = [];
const page = async (o = {}) => { const p = await (await b.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, ...o })).newPage(); p.on("pageerror", (e) => errs.push(e.message)); p.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errs.push(m.text()); }); return p; };
const p = await page();
const shot = async (q, n) => { await q.waitForTimeout(600); await q.screenshot({ path: `${OUT}/${n}.png` }); };

// Administrator: organisation, domain, mailbox with a recovery email.
const owner = (await call("POST", "/auth/register", null, { email: `kunal${RUN}@fr.example`, name: "Kunal", password: "owner long passphrase" })).body.token;
const org = (await call("POST", "/orgs", owner, { name: `Frequent Research ${RUN}` })).body.id;
await call("POST", `/orgs/${org}/domains`, owner, { name: DOMAIN });
await db.query("UPDATE domains SET verified_at = now() WHERE name = $1", [DOMAIN]);
await p.goto(WEB); await p.fill("#email", `kunal${RUN}@fr.example`); await p.fill("#password", "owner long passphrase"); await p.click("button[type=submit]"); await p.waitForSelector("text=Sign out");
await p.goto(WEB + "#accounts"); await p.click("text=New mailbox");
await p.fill("#mb-name", "Anita Rao"); await p.fill("#mb-local", "anita"); await p.fill("#mb-recovery", HOME); await p.click("text=Create mailbox");
await p.waitForSelector(`text=Password for ${ADDRESS}`);
await p.click("text=I've passed it on safely");
await p.click(`role=button[name='Recovery email for ${ADDRESS}']`); await p.waitForSelector("text=a•••@personal.example");
await shot(p, "01-admin-recovery-email");

// The person, signed in to nothing, confirms from the email.
const q = await page();
await q.goto(await linkFor(HOME, "mailbox-confirm")); await q.click("text=Confirm this address"); await q.waitForSelector("text=Recovery email confirmed");

// Forgot, where the mailbox is opened.
await p.goto(WEB + "#inbox"); await p.waitForSelector("text=Open your mailbox"); await p.fill("#wm-address", ADDRESS);
await shot(p, "02-open-mailbox");
await p.click("text=Forgot your password?"); await p.click("text=Send reset link"); await p.waitForSelector("text=If that mailbox has a recovery email");
await shot(p, "03-link-sent");
// And from the SampMail sign-in page, without an account.
const phone = await page({ viewport: { width: 390, height: 844 } });
await phone.goto(WEB); await phone.click("text=Forgot your password?"); await phone.click("text=I forgot my mailbox password"); await phone.waitForSelector("text=Reset your mailbox password");
await shot(phone, "04-phone-forgot");

const link = await linkFor(HOME, "mailbox-reset");
await q.goto("about:blank"); await q.goto(link); await q.fill("#mailbox-new-password", "short"); await q.click("text=Save new password"); await q.waitForSelector("text=Use at least 10 characters.");
await q.fill("#mailbox-new-password", NEW); await shot(q, "05-new-password"); await q.click("text=Save new password"); await q.waitForSelector("text=Password changed");
if (q.url().includes("smp_") && !(await q.isVisible("text=Open My Email"))) fail("no way on from the done page");
await q.click("text=Open My Email"); await q.waitForSelector("text=Welcome back."); if (q.url().includes("smp_")) fail("the token stays in the address bar");
await q.goto("about:blank"); await q.goto(link); await q.fill("#mailbox-new-password", NEW); await q.click("text=Save new password"); await q.click("text=Ask for a new link"); await q.waitForSelector("#forgot-address");

// The new password opens the mailbox; the recovery email can be changed there.
await p.click("text=Back to sign in"); await p.fill("#wm-address", ADDRESS); await p.fill("#wm-password", NEW); await p.click("text=Open mailbox"); await p.waitForSelector("role=navigation[name=Folders]");
if (await p.isVisible("text=Add a recovery email, so")) fail("asks for a recovery email that's already there");
await p.click("role=button[name='Mail settings']"); await p.click("role=tab[name='Recovery email']"); await p.waitForSelector(`text=${HOME}`);
await p.fill("#rec-email", `second${RUN}@personal.example`); await p.fill("#rec-password", "wrong password"); await p.click("text=Send confirmation link"); await p.waitForSelector("text=That isn't this mailbox's password.");
await p.fill("#rec-password", NEW); await p.click("text=Send confirmation link"); await p.waitForSelector("text=Open the link we sent there");
await shot(p, "06-mail-settings");
await p.fill("#rec-password", NEW); await p.click("text=Remove recovery email"); await p.waitForSelector("text=No recovery email yet.");
await p.click("text=Back to mail"); await p.waitForSelector("text=Add a recovery email, so"); await shot(p, "07-reminder");
await p.click("text=Add recovery email"); await p.waitForSelector("#rec-email");

await b.close(); await db.end();
if (errs.length) fail("browser errors: " + errs.join("\n"));
console.log("mailbox recovery: ok");
