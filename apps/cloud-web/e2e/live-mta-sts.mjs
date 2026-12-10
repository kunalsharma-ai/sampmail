/**
 * Browser test of secure delivery on a domain (MTA-STS and TLS reports) against a running API with MTA_STS_HOST and
 * PUBLIC_API_URL set. Adds a domain (marked verified in the database), posts two TLS reports to /v1/tls-reports like
 * a receiving provider would, checks the records and report table, switches MTA-STS to enforce and reads the policy.
 *   WEB_URL=http://127.0.0.1:8766/ API_URL=http://127.0.0.1:4100 DATABASE_URL=postgres://… node e2e/live-mta-sts.mjs
 */
import { createRequire } from "node:module";
import { request } from "node:http";
import { mkdirSync } from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const pg = require("pg");
const OUT = process.env.SHOTS_DIR ?? "e2e-shots";
mkdirSync(OUT, { recursive: true });
const base = process.env.WEB_URL ?? "http://127.0.0.1:8766/";
const API = process.env.API_URL ?? "http://127.0.0.1:4100";
if (!process.env.DATABASE_URL) throw new Error("set DATABASE_URL");
const RUN = Date.now(), DOMAIN = `fr${RUN}.example`;
const fail = (m) => { throw new Error(m); };

const b = await chromium.launch({ args: ["--no-sandbox"] });
const p = await (await b.newContext({ viewport: { width: 1440, height: 1100 }, deviceScaleFactor: Number(process.env.SCALE ?? 1) })).newPage();
const errs = []; p.on("pageerror", (e) => errs.push(e.message));
p.on("dialog", (d) => d.accept());
const shot = async (n) => { await p.waitForTimeout(500); await p.screenshot({ path: `${OUT}/${n}.png`, fullPage: true }); };

await p.goto(base); await p.click("text=New to SampMail? Create an account");
await p.fill("#name", "Anita Rao"); await p.fill("#email", `sts+${RUN}@fr.example`); await p.fill("#password", "a long enough passphrase");
await p.click("button[type=submit]"); await p.waitForSelector("text=Set up your organisation");
await p.fill("#org", `Frequent Research ${RUN}`); await p.click("button[type=submit]"); await p.waitForSelector("text=Sign out");
await p.goto(base + "#domains"); await p.fill("#new-domain", DOMAIN); await p.click("text=Add domain"); await p.waitForSelector("text=Ownership not proved");
const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
await db.query("UPDATE domains SET verified_at = now() WHERE name = $1", [DOMAIN]); await db.end();

const report = (id, org, ok, bad, day) => ({
  "organization-name": org, "date-range": { "start-datetime": `2026-12-0${day}T00:00:00Z`, "end-datetime": `2026-12-0${day}T23:59:59Z` }, "report-id": id,
  policies: [{ policy: { "policy-type": "sts", "policy-domain": DOMAIN, "mx-host": ["mx1.mail.example.com"] },
    summary: { "total-successful-session-count": ok, "total-failure-session-count": bad },
    "failure-details": bad ? [{ "result-type": "certificate-host-mismatch", "receiving-mx-hostname": "mx1.mail.example.com", "failed-session-count": bad }] : [] }],
});
for (const [id, org, ok, bad, day] of [["g1", "Google Inc.", 1840, 0, 8], ["m1", "Microsoft Corporation", 512, 3, 9]]) {
  const r = await fetch(`${API}/v1/tls-reports`, { method: "POST", headers: { "content-type": "application/tlsrpt+json" }, body: JSON.stringify(report(id, org, ok, bad, day)) });
  if ((await r.json()).stored !== 1) fail("report not stored");
}

await p.reload(); await p.click(`text=${DOMAIN}`);
await p.waitForSelector("text=MTA-STS (secure delivery)");
await p.waitForSelector(`text=_mta-sts.${DOMAIN}`); await p.waitForSelector(`text=mta-sts.mail.example.com`); await p.waitForSelector(`text=_smtp._tls.${DOMAIN}`);
await p.waitForSelector("text=2,352 secure connections"); await p.waitForSelector("text=certificate-host-mismatch at mx1.mail.example.com");
await p.locator("[aria-label='Secure delivery']").scrollIntoViewIfNeeded(); await shot("t1-secure-delivery-testing");

await p.click("[role=radio]:has-text('Enforce')");
await p.waitForSelector("[role=radio][aria-checked=true]:has-text('Enforce')");
const policy = await new Promise((res, rej) => { const u = new URL(API); request({ host: u.hostname, port: u.port, path: "/.well-known/mta-sts.txt", headers: { host: `mta-sts.${DOMAIN}` } }, (r) => { let s = ""; r.on("data", (c) => (s += c)); r.on("end", () => res(s)); }).on("error", rej).end(); });
if (!/mode: enforce/.test(policy)) fail("policy not enforce: " + policy);
await shot("t2-enforce");
if (errs.length) fail("page errors: " + errs.join("; "));
await b.close();
console.log("live-mta-sts: ok");
