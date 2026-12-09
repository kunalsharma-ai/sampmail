/**
 * Browser test of password reset and invitations against a running Core API that sends SampMail's own email:
 * owner invites a colleague → colleague opens the emailed link, creates an account and joins → forgot password →
 * emailed reset link → new password → sign in.
 * API env: SYSTEM_MAIL_MODULE=sampmail-ops/system, WEB_APP_URL=<WEB_URL without the trailing slash>, SMTP_RELAY_* to
 * e2e/smtp-sink.mjs. The test creates that system module itself; DATABASE_URL lets it mark its domain verified
 * (test shortcut for environments without DNS).
 *   WEB_URL=http://127.0.0.1:8766/ API_URL=http://127.0.0.1:4100 MAIL_DIR=/tmp/mail DATABASE_URL=postgres://… node e2e/live-accounts.mjs
 */
import { createRequire } from "node:module";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const OUT = process.env.SHOTS_DIR ?? "e2e-shots";
mkdirSync(OUT, { recursive: true });
const WEB = process.env.WEB_URL ?? "http://127.0.0.1:8766/";
const API = (process.env.API_URL ?? "http://127.0.0.1:4100") + "/v1";
const MAIL = process.env.MAIL_DIR ?? "/tmp/mail";
const RUN = Date.now();

async function call(method, path, token, body) {
  const r = await fetch(API + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json().catch(() => null) };
}
const qp = (s) => s.replace(/=\r?\n/g, "").replace(/=([0-9A-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
async function linkFor(to, kind) {
  for (let i = 0; i < 40; i++) {
    const files = readdirSync(MAIL).filter((f) => f.startsWith(to + ".")).sort();
    for (const f of files.reverse()) {
      const m = qp(readFileSync(`${MAIL}/${f}`, "utf8")).match(new RegExp(`(https?://[^\\s"<]+#${kind}=[A-Za-z0-9_%-]+)`));
      if (m) return m[1];
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`no ${kind} email for ${to}`);
}

// System module that sends SampMail's own email.
let ops = await call("POST", "/auth/register", null, { email: "ops@sampmail-ops.example", name: "Ops", password: "ops long passphrase" });
if (ops.status === 409) ops = await call("POST", "/auth/login", null, { email: "ops@sampmail-ops.example", password: "ops long passphrase" });
const opsTok = ops.body.token;
let opsOrg = (await call("GET", "/me", opsTok)).body.organisations.find((o) => o.slug === "sampmail-ops")?.id;
if (!opsOrg) opsOrg = (await call("POST", "/orgs", opsTok, { name: "SampMail Ops", slug: "sampmail-ops" })).body.id;
const doms = (await call("GET", `/orgs/${opsOrg}/domains`, opsTok)).body;
if (!doms.some((d) => d.name === "sampmail-ops.example")) await call("POST", `/orgs/${opsOrg}/domains`, opsTok, { name: "sampmail-ops.example" });
if (process.env.DATABASE_URL) {
  const pg = require("pg"); const c = new pg.Client({ connectionString: process.env.DATABASE_URL }); await c.connect();
  await c.query("UPDATE domains SET verified_at = COALESCE(verified_at, now()) WHERE name = 'sampmail-ops.example'"); await c.end();
}
const mod = await call("POST", `/orgs/${opsOrg}/modules`, opsTok, { slug: "system", name: "SampMail system", fromEmail: "no-reply@sampmail-ops.example", fromName: "SampMail", hourlyLimit: 1000, dailyLimit: 10000 });
if (![201, 409].includes(mod.status)) throw new Error("system module: " + JSON.stringify(mod.body));

// Owner and organisation.
const ownerEmail = `owner${RUN}@fr.example`, guestEmail = `meena${RUN}@fr.example`;
const owner = (await call("POST", "/auth/register", null, { email: ownerEmail, name: "Kunal", password: "owner long passphrase" })).body.token;
await call("POST", "/orgs", owner, { name: `Frequent Research ${RUN}` });

const b = await chromium.launch({ args: ["--no-sandbox"] });
const errs = [];
const page = async () => { const p = await (await b.newContext({ viewport: { width: 1440, height: 900 } })).newPage(); p.on("pageerror", (e) => errs.push(e.message)); p.on("console", (m) => { if (m.type() === "error") errs.push(m.text()); }); return p; };
const shot = async (p, n) => { await p.waitForTimeout(700); await p.screenshot({ path: `${OUT}/${n}.png` }); };

const p = await page();
await p.goto(WEB); await p.fill("#email", ownerEmail); await p.fill("#password", "owner long passphrase"); await p.click("button[type=submit]");
await p.waitForSelector("text=Sign out"); await p.goto(WEB + "#settings"); await p.waitForSelector("text=Team");
await p.fill("#inv-email", guestEmail); await p.selectOption("#inv-role", "developer"); await p.click("button:has-text('Invite')");
await p.waitForSelector(`text=Invitation emailed to ${guestEmail}`); await p.waitForSelector(`td:has-text('${guestEmail}')`); await shot(p, "a1-team-invited");

const link = await linkFor(guestEmail, "invite");
const g = await page();
await g.goto(link); await g.waitForSelector("text=Create your account"); await g.waitForSelector(`text=to join`);
await shot(g, "a2-invite-signup");
await g.fill("#name", "Meena"); await g.fill("#password", "meena long passphrase"); await g.click("button[type=submit]");
await g.waitForSelector("text=Accept invitation"); await shot(g, "a3-invite-accept");
await g.click("text=Accept invitation"); await g.waitForSelector("text=Meena · developer");
if ((await g.evaluate(() => location.hash)).includes("invite=")) throw new Error("invite token left in the address bar");
await shot(g, "a4-joined");
await p.reload(); await p.waitForSelector(`td:has-text('Meena')`); await shot(p, "a5-team-member");

const r = await page();
await r.goto(WEB); await r.click("text=Forgot your password?"); await r.fill("#email", guestEmail); await r.click("text=Send reset link");
await r.waitForSelector("text=If an account uses that email"); await shot(r, "a6-forgot-sent");
const reset = await linkFor(guestEmail, "reset");
await r.goto(reset); await r.waitForSelector("text=Choose a new password");
await r.fill("#new-password", "short"); await r.click("text=Save new password"); await r.waitForSelector("#new-password-err");
await r.fill("#new-password", "meena brand new passphrase"); await r.click("text=Save new password"); await r.waitForSelector("text=Password changed");
await shot(r, "a7-reset-done");
await r.click("text=Go to sign in"); await r.fill("#email", guestEmail); await r.fill("#password", "meena brand new passphrase"); await r.click("button[type=submit]");
await r.waitForSelector("text=Sign out");
await r.goto(reset); await r.waitForSelector("text=Choose a new password"); await r.fill("#new-password", "another brand new passphrase"); await r.click("text=Save new password");
await r.waitForSelector("text=Ask for a new link");

const unexpected = errs.filter((e) => !/status of 4\d\d/.test(e));
console.log(JSON.stringify({ unexpectedErrors: unexpected }));
if (unexpected.length) process.exitCode = 1;
await b.close();
