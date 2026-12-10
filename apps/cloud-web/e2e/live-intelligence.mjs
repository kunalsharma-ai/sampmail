/**
 * Browser test of delivery intelligence against a running Core API (workers running, so the guard checks every
 * minute) and e2e/smtp-sink.mjs: a forecast for a draft built from real history, warm-up switched on for a sender,
 * and a campaign held by the guard after its bounces spike, then resumed from the Delivery screen.
 *   WEB_URL=http://127.0.0.1:8766/ API_URL=http://127.0.0.1:4100 DATABASE_URL=postgres://… node e2e/live-intelligence.mjs
 */
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const OUT = process.env.SHOTS_DIR ?? "e2e-shots";
const API = process.env.API_URL ?? "http://127.0.0.1:4100";
mkdirSync(OUT, { recursive: true });
const RUN = Date.now(), DOMAIN = `di${RUN}.example`;
const base = process.env.WEB_URL ?? "http://127.0.0.1:8766/";
if (!process.env.DATABASE_URL) throw new Error("set DATABASE_URL");
const fail = (m) => { throw new Error(m); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const b = await chromium.launch({ args: ["--no-sandbox"] });
const p = await (await b.newContext({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 2 })).newPage();
const errs = []; p.on("pageerror", (e) => errs.push(e.message)); p.on("console", (m) => { if (m.type() === "error") errs.push(m.text()); });
const shot = async (n, full = false) => { await p.waitForTimeout(700); return p.screenshot({ path: `${OUT}/${n}.png`, fullPage: full }); };

await p.goto(base); await p.click("text=New to SampMail? Create an account");
await p.fill("#name", "Kunal Sharma"); await p.fill("#email", `kunal+${RUN}@fr.example`); await p.fill("#password", "a long enough passphrase");
await p.click("button[type=submit]"); await p.waitForSelector("text=Set up your organisation");
await p.fill("#org", `Frequent Research ${RUN}`); await p.click("button[type=submit]"); await p.waitForSelector("text=Sign out");
await p.goto(base + "#domains"); await p.fill("#new-domain", DOMAIN); await p.click("text=Add domain"); await p.waitForSelector("text=Ownership not proved");
const pg = require("pg"); const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
await db.query("UPDATE domains SET verified_at = now() WHERE name = $1", [DOMAIN]);
const token = await p.evaluate(() => sessionStorage.getItem("sampmail.session"));
const orgId = (await db.query("SELECT org_id FROM domains WHERE name = $1", [DOMAIN])).rows[0].org_id;
const H = { "content-type": "application/json", authorization: `Bearer ${token}` };
const post = async (path, body) => { const r = await fetch(`${API}/v1/orgs/${orgId}${path}`, { method: "POST", headers: H, body: JSON.stringify(body ?? {}) }); if (r.status >= 300) fail(`${path} ${r.status} ${await r.text()}`); return r.json(); };
const mod = await post("/modules", { slug: "news", name: "Newsletter", fromEmail: `hello@${DOMAIN}`, fromName: "Frequent Research", hourlyLimit: 5000, dailyLimit: 20000 });
await post("/modules", { slug: "launch", name: "Launch sender", fromEmail: `launch@${DOMAIN}`, fromName: "Frequent Research", hourlyLimit: 5000, dailyLimit: 20000 });

// History: a first send to 150 people; 60 engaged, 5 bounced, everyone else accepted.
const list = await post("/lists", { name: "Panel members" });
const csv = "email,name\n" + Array.from({ length: 150 }, (_, i) => `p${String(i).padStart(3, "0")}@${["gmail.example", "yahoo.example", "corp.example", "old-isp.example"][i % 4]},P${i}`).join("\n") + "\ninfo@corp.example,Info\nsales@corp.example,Sales\nhr@corp.example,HR\nadmin@corp.example,Admin\nsupport@corp.example,Support";
await post(`/lists/${list.id}/import`, { csv, fileName: "panel.csv", consent: true });
const first = await post("/campaigns", { name: "November update", moduleId: mod.id, listId: list.id, subject: "November", html: "<p>Hi</p>" });
await post(`/campaigns/${first.id}/schedule`, {});
for (let i = 0; i < 20; i++) { if ((await db.query("SELECT count(*)::int AS n FROM messages WHERE campaign_id = $1", [first.id])).rows[0].n >= 155) break; await sleep(1000); }
await sleep(4000);
await db.query("UPDATE messages SET status = 'accepted', created_at = now() - interval '20 days' WHERE campaign_id = $1", [first.id]);
await db.query("UPDATE messages SET status = 'bounced' WHERE campaign_id = $1 AND to_email LIKE '%@old-isp.example' AND to_email < 'p020'", [first.id]);
await db.query("UPDATE messages SET opened_at = now() - interval '19 days' WHERE campaign_id = $1 AND to_email < 'p060'", [first.id]);

// Forecast on a new draft.
const draft = await post("/campaigns", { name: "December surveys", moduleId: mod.id, listId: list.id, subject: "New surveys", html: "<p>Hi {{first_name}}</p>" });
await p.goto(base + "#campaigns"); await p.click("text=December surveys");
await p.waitForSelector("[aria-label='Delivery forecast'] >> text=expected bounces");
await p.waitForSelector("text=5 recipients have bounced before.");
await p.waitForSelector("text=/5 recipients are role addresses/");
await shot("i1-forecast", true);

// Warm-up for the new sender.
await p.goto(base + "#delivery"); await p.waitForSelector("text=Senders and warm-up");
await p.getByRole("checkbox", { name: "Warm-up for Launch sender" }).click({ noWaitAfter: true }); await p.waitForSelector("text=Warm-up on for Launch sender.");
await p.waitForSelector("text=Day 1 of warm-up: up to 50");

// A bought list: 120 people, 14 of the first 110 bounce. The guard holds it within a minute.
const bought = await post("/lists", { name: "Bought list" });
await post(`/lists/${bought.id}/import`, { csv: "email\n" + Array.from({ length: 130 }, (_, i) => `x${i}@d${i % 9}.example`).join("\n"), fileName: "bought.csv", consent: true });
const blast = await post("/campaigns", { name: "Big promotion", moduleId: mod.id, listId: bought.id, subject: "Offer", html: "<p>Offer</p>" });
await post(`/campaigns/${blast.id}/schedule`, {});
for (let i = 0; i < 20; i++) { if ((await db.query("SELECT count(*)::int AS n FROM messages WHERE campaign_id = $1", [blast.id])).rows[0].n >= 130) break; await sleep(1000); }
await sleep(3000);
const ids = (await db.query("SELECT id FROM messages WHERE campaign_id = $1 ORDER BY to_email", [blast.id])).rows.map((r) => r.id);
await db.query("UPDATE messages SET status = 'accepted' WHERE id = ANY($1)", [ids.slice(0, 96)]);
await db.query("UPDATE messages SET status = 'bounced' WHERE id = ANY($1)", [ids.slice(96, 110)]);
await db.query("UPDATE messages SET status = 'queued', next_attempt_at = now() + interval '1 hour' WHERE id = ANY($1)", [ids.slice(110)]);
for (let i = 0; i < 80; i++) { if ((await db.query("SELECT held_at FROM campaigns WHERE id = $1", [blast.id])).rows[0].held_at) break; await sleep(1000); }
await p.reload(); await p.waitForSelector("text=“Big promotion” is on hold.");
await p.waitForSelector("[aria-label='Self-healing'] >> text=Held a campaign:");
await shot("i2-held-and-warmup", true);
await p.getByRole("button", { name: "Let it carry on" }).click({ noWaitAfter: true }); await p.waitForSelector("text=“Big promotion” carries on.", { timeout: 8000 }).catch(async (e) => { await shot("debug", true); throw e; });
await p.waitForSelector("[aria-label='Self-healing'] >> text=Resumed:");
await shot("i3-resumed");
await db.end();
if (errs.length) fail("page errors: " + errs.join(" | "));
await b.close();
console.log("live-intelligence: all checks passed");
