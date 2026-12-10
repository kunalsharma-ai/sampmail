/**
 * Seeds a running SampMail API for the mail-server CI test: an account, an organisation, a verified domain
 * ci.sampmail.test, the mailbox anita@ and the alias sales@ → anita@. Prints the mailbox password.
 *   API_URL=http://127.0.0.1:4000 DATABASE_URL=postgres://… API_DIR=services/core-api node tests/seed.mjs
 */
import { createRequire } from "node:module";
import { resolve } from "node:path";
const require = createRequire(resolve(process.env.API_DIR ?? "services/core-api", "package.json"));
const pg = require("pg");
const API = (process.env.API_URL ?? "http://127.0.0.1:4000").replace(/\/$/, "") + "/v1";
const DOMAIN = process.env.SEED_DOMAIN ?? "ci.sampmail.test";
const PW = "anita ci mailbox passphrase";

async function call(method, path, body, token) {
  const r = await fetch(API + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${path} → ${r.status} ${text}`);
  return text ? JSON.parse(text) : {};
}

const { token } = await call("POST", "/auth/register", { name: "CI Owner", email: "owner@ci.sampmail.test", password: "a long enough ci passphrase" });
const org = await call("POST", "/orgs", { name: "SampMail CI" }, token);
const orgId = org.id ?? org.organisation?.id;
const domain = await call("POST", `/orgs/${orgId}/domains`, { name: DOMAIN }, token);
const domainId = domain.id ?? domain.domain?.id;
const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
await db.query("UPDATE domains SET verified_at = now() WHERE id = $1", [domainId]); await db.end();
await call("POST", `/orgs/${orgId}/mailboxes`, { domainId, localPart: "anita", name: "Anita Rao", quotaMb: 1024, password: PW }, token);
await call("POST", `/orgs/${orgId}/aliases`, { domainId, localPart: "sales", destinations: [`anita@${DOMAIN}`] }, token);
console.log(PW);
