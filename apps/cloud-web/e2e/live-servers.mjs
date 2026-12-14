/**
 * Browser test of the mail server wizard against the API started by services/core-api/test/servers-sandbox.ts
 * (in-memory DNS, a private sshd standing in for the server, a stand-in playbook). Walks the 10 steps, creates the
 * server, runs the checks before and after adding SampMail's key, deploys, follows the log and runs a health check.
 *   WEB_URL=http://127.0.0.1:8766/ KEYS_FILE=<from the sandbox's first line> node e2e/live-servers.mjs
 */
import { createRequire } from "node:module";
import { appendFileSync, mkdirSync } from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const OUT = process.env.SHOTS_DIR ?? "e2e-shots";
mkdirSync(OUT, { recursive: true });
const base = process.env.WEB_URL ?? "http://127.0.0.1:8766/";
if (!process.env.KEYS_FILE) throw new Error("set KEYS_FILE");
const RUN = Date.now();

const b = await chromium.launch({ args: ["--no-sandbox"] });
const p = await (await b.newContext({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: Number(process.env.SCALE ?? 1) })).newPage();
const errs = []; p.on("pageerror", (e) => errs.push(e.message));
p.on("dialog", (d) => d.accept());
const shot = async (n) => { await p.waitForTimeout(500); await p.screenshot({ path: `${OUT}/${n}.png` }); };

await p.goto(base); await p.click("text=New to SampMail? Create an account");
await p.fill("#name", "Ravi Infra"); await p.fill("#email", `infra+${RUN}@fr.example`); await p.fill("#password", "a long enough passphrase");
await p.click("button[type=submit]"); await p.waitForSelector("text=Set up your organisation");
await p.fill("#org", `Frequent Research ${RUN}`); await p.click("button[type=submit]"); await p.waitForSelector("text=Sign out");

await p.goto(base + "#servers"); await p.waitForSelector("text=No mail servers yet");
await p.click("text=Create mail server"); await p.waitForSelector("text=Step 1 of 10");
await p.click("text=Your VPS"); await p.click("button:has-text('Next')");
await p.selectOption("#sv-provider", "other"); // a provider not in the list: its name and region typed in
await p.fill("#sv-hosting", "Our rack"); await p.fill("#sv-region", "Falkenstein");
await p.fill("#sv-hostname", "mx1.servers.example"); await p.fill("#sv-ipv4", "127.0.0.1");
await shot("s1-wizard-address");
for (let i = 0; i < 6; i++) await p.click("button:has-text('Next')");
await p.waitForSelector("text=Step 8 of 10"); await shot("s2-wizard-security");
await p.click("button:has-text('Review')"); await p.waitForSelector("text=DNS records to add"); await shot("s3-wizard-review");
await p.click("button:has-text('Create server')"); await p.waitForSelector("[data-testid=ssh-key]");

// Checks before SampMail's key is on the server: SSH sign-in fails, so no deploy.
await p.click("button:has-text('Run checks')");
await p.waitForSelector("[role=dialog] .chip:text-is('Checks failed')", { timeout: 60000 });
await shot("s4-checks-without-key");

// Add the key the wizard made, as the person would on the server.
const key = await p.textContent("[data-testid=ssh-key]");
appendFileSync(process.env.KEYS_FILE, key.trim() + "\n");
await p.click("button:has-text('Run checks')");
await p.waitForSelector("[role=dialog] .chip:text-is('Ready to deploy')", { timeout: 60000 });
await shot("s5-checks-passed");

await p.click("button:has-text('Deploy v1')");
await p.waitForSelector("[data-testid=run-log]:has-text('PLAY RECAP')", { timeout: 120000 });
await p.waitForSelector("[role=dialog] .chip:text-is('Running')", { timeout: 60000 });
await shot("s6-deployed");

await p.click("button:has-text('Health check')");
await p.waitForSelector("text=/Health \\(/", { timeout: 60000 });
await shot("s7-health");
await p.click("[aria-label=Close]"); await p.waitForSelector("text=mx1.servers.example · 127.0.0.1"); await shot("s8-list");

if (errs.length) throw new Error("page errors: " + errs.join("; "));
await b.close();
console.log("live-servers: ok");
