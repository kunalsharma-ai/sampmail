/**
 * Prepares a SampMail API for a load or recovery test: an account, an organisation, a verified domain (set in the
 * database), a sending module with an OTP template and an API key. Prints JSON: { token, orgId, moduleId, key }.
 *   API_URL=http://127.0.0.1:4000 DATABASE_URL=postgres://… node tools/load/setup.mjs
 * Run from the repository root (it uses services/core-api's pg).
 */
import { createRequire } from "node:module";
import { resolve } from "node:path";
const require = createRequire(resolve("services/core-api/package.json"));
const pg = require("pg");
const API = (process.env.API_URL ?? "http://127.0.0.1:4000").replace(/\/$/, "") + "/v1";
const RUN = process.env.RUN_ID ?? String(Date.now());
const call = async (method, path, body, token) => {
  const r = await fetch(API + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); if (!r.ok) throw new Error(`${method} ${path} → ${r.status} ${t}`); return t ? JSON.parse(t) : {};
};
const email = `load-${RUN}@load.example`, password = "a long enough load-test passphrase";
const { token } = await call("POST", "/auth/register", { name: "Load Test", email, password });
const org = await call("POST", "/orgs", { name: `Load ${RUN}` }, token);
const domain = await call("POST", `/orgs/${org.id}/domains`, { name: `load${RUN}.example` }, token);
const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
await db.query("UPDATE domains SET verified_at = now() WHERE id = $1", [domain.id]); await db.end();
const mod = await call("POST", `/orgs/${org.id}/modules`, { slug: "load", name: "Load test", fromName: "Load test", fromEmail: `otp@load${RUN}.example`, hourlyLimit: 100000, dailyLimit: 1000000 }, token);
await call("PUT", `/orgs/${org.id}/modules/${mod.id}/templates/otp`, { kind: "otp", subject: "Your code is {{code}}", html: "<p>Your code is <b>{{code}}</b></p>", text: "Your code is {{code}}" }, token);
const key = await call("POST", `/orgs/${org.id}/modules/${mod.id}/keys`, { name: "load test" }, token);
console.log(JSON.stringify({ token, email, password, orgId: org.id, moduleId: mod.id, key: key.key }));
