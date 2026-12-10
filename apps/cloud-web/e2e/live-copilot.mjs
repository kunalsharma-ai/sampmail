/**
 * Browser test of the security copilot against the real API, with test/ai-stub.ts standing in for SampMail's own
 * model server (NOT a model: it cites the first facts it's given). Detections, a lookalike domain and a backup alert
 * are recorded in the database the way threat protection and backups record them.
 *   WEB_URL=… DATABASE_URL=… node e2e/live-copilot.mjs   (API with AI_BASE_URL = the stand-in)
 */
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const OUT = process.env.SHOTS_DIR ?? "e2e-shots";
mkdirSync(OUT, { recursive: true });
const RUN = Date.now(), DOMAIN = `frequentresearch${RUN % 100000}.example`, ANITA = `anita@${DOMAIN}`;
const base = process.env.WEB_URL ?? "http://127.0.0.1:8766/";
if (!process.env.DATABASE_URL) throw new Error("set DATABASE_URL");
const fail = (m) => { throw new Error(m); };
const b = await chromium.launch({ args: ["--no-sandbox"] });
const p = await (await b.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 })).newPage();
const errs = []; p.on("pageerror", (e) => errs.push(e.message)); p.on("console", (m) => { if (m.type() === "error") errs.push(m.text()); });
const shot = async (n) => { await p.waitForTimeout(600); return p.screenshot({ path: `${OUT}/${n}.png` }); };
const pg = require("pg"); const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();

await p.goto(base); await p.click("text=New to SampMail? Create an account");
await p.fill("#name", "Kunal Sharma"); await p.fill("#email", `kunal+${RUN}@fr.example`); await p.fill("#password", "a long enough passphrase");
await p.click("button[type=submit]"); await p.waitForSelector("text=Set up your organisation");
await p.fill("#org", `Frequent Research ${RUN}`); await p.click("button[type=submit]"); await p.waitForSelector("text=Sign out");
await p.goto(base + "#domains"); await p.fill("#new-domain", DOMAIN); await p.click("text=Add domain"); await p.waitForSelector("text=Ownership not proved");
await db.query("UPDATE domains SET verified_at = now() WHERE name = $1", [DOMAIN]);
await p.goto(base + "#accounts"); await p.waitForSelector("text=New mailbox");
await p.click("text=New mailbox"); await p.fill("#mb-name", "Anita Rao"); await p.fill("#mb-local", "anita"); await p.check("text=I'll type one");
await p.fill("#mb-pw", "anita mailbox passphrase"); await p.click("text=Create mailbox"); await p.waitForSelector(`text=${ANITA} created.`);

const { org_id: org, id: mb } = (await db.query("SELECT org_id, id FROM mailboxes WHERE address = $1", [ANITA])).rows[0];
const label = DOMAIN.split(".")[0];
await db.query(`INSERT INTO threat_events (org_id, mailbox_id, recipient, from_address, from_name, subject, kinds, action, score, reasons) VALUES
  ($1,$2,$3,$4,'Accounts Team','Updated bank details for invoice 4471','{lookalike}','quarantine',90,$5),
  ($1,$2,$3,'kunal.sharma.office@gmail.example','Kunal Sharma','Are you at your desk?','{impersonation}','warn',60,'[{"detail":"Uses the name of Kunal Sharma from an outside address"}]'),
  ($1,$2,$3,'hr@payroll-partner.example','HR','Salary slip November','{attachment}','quarantine',95,'[{"detail":"Salary-Nov.pdf.exe is a Windows program disguised as a document"}]')`,
  [org, mb, ANITA, `accounts@${label}.co`, JSON.stringify([{ detail: `${label}.co looks like your domain ${DOMAIN}` }])]);
await db.query(`INSERT INTO lookalike_domains (org_id, domain, lookalike, technique, has_mx) VALUES ($1,$2,$3,'different_ending',true)`, [org, DOMAIN, `${label}.co`]);
await db.query(`INSERT INTO security_alerts (org_id, mailbox_id, kind, detail) VALUES ($1,$2,'mass_deletion','{"previous":240,"deleted":231,"rewritten":0,"added":0,"current":9}')`, [org, mb]);

await p.goto(base + "#security"); await p.reload();
await p.click("role=tab[name='Security copilot']"); await p.waitForSelector("text=What to look at");
await p.waitForSelector("text=1 mailbox lost or changed most of their mail");
await p.waitForSelector("text=Owners or admins without two-step sign-in");
await p.click("role=button[name='What needs my attention today?']");
await p.waitForSelector("text=Sources (2)").catch(async (e) => { await shot("p-fail"); throw e; });
await p.click("text=Sources (2)");
await shot("p1-security-copilot");
const answer = await p.locator("ol[aria-label=Conversation] li").last().innerText();
if (/F999/.test(answer)) fail("invented citation shown");
await db.end();
const unexpected = errs.filter((e) => !/status of 4\d\d/.test(e));
await b.close();
if (unexpected.length) fail("console errors: " + unexpected.join(" | "));
console.log("live security copilot flow OK");
