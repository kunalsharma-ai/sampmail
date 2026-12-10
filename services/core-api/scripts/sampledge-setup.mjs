#!/usr/bin/env node
/**
 * Connects a Sampledge product to SampMail Core and prints the settings the product needs.
 * Creates the product's module with its starter templates, a new API key and (optionally) a webhook.
 * Safe to run again: an already connected product gets a new key and any missing templates.
 *
 *   SAMPMAIL_API=https://core-api.yourdomain ADMIN_EMAIL=… ADMIN_PASSWORD=… [ADMIN_MFA_CODE=123456] \
 *   ORG=frequent-research PRODUCT=samptrek FROM_EMAIL=projects@samptrek.com \
 *   [FROM_NAME=Samptrek] [HOURLY_LIMIT=…] [DAILY_LIMIT=…] [KEY_ALLOWED_IPS=203.0.113.10/32,…] \
 *   [WEBHOOK_URL=https://…] [ADOPT_MODULE=mfr-otp] \
 *   node scripts/sampledge-setup.mjs
 *
 * PRODUCT=list prints the products. ADOPT_MODULE connects an existing module (such as the MFR OTP pilot) instead of creating one.
 */
const env = process.env;
const need = (k) => { if (!env[k]) { console.error(`Set ${k}.`); process.exit(2); } return env[k]; };
const API = need("SAMPMAIL_API").replace(/\/+$/, "") + "/v1";
let token = null;

async function call(method, path, body) {
  const res = await fetch(API + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => null);
  if (!res.ok) { const e = new Error(`${method} ${path}: ${res.status} ${data?.message ?? ""}${data?.fields ? " " + data.fields.map((f) => `${f.field}: ${f.problem}`).join("; ") : ""}`); e.status = res.status; e.data = data; throw e; }
  return data;
}

const login = await call("POST", "/auth/login", { email: need("ADMIN_EMAIL"), password: need("ADMIN_PASSWORD") });
token = login.token;
if (login.mfaRequired) await call("POST", "/auth/mfa/verify", { code: need("ADMIN_MFA_CODE") });

const me = await call("GET", "/me");
const org = me.organisations.find((o) => o.slug === need("ORG") || o.id === env.ORG);
if (!org) { console.error(`You're not a member of an organisation called "${env.ORG}". Yours: ${me.organisations.map((o) => o.slug).join(", ") || "none"}`); process.exit(1); }

const products = await call("GET", `/orgs/${org.id}/sampledge`);
if (need("PRODUCT") === "list") {
  for (const p of products) console.log(`${p.id.padEnd(20)} ${p.module ? `connected (${p.module.slug}, ${p.module.from_email})` : "not connected"}  ${p.sends}`);
  process.exit(0);
}
const product = products.find((p) => p.id === env.PRODUCT);
if (!product) { console.error(`Unknown product "${env.PRODUCT}". Products: ${products.map((p) => p.id).join(", ")}`); process.exit(2); }

const from = need("FROM_EMAIL").toLowerCase();
const domainName = from.split("@")[1];
const domains = await call("GET", `/orgs/${org.id}/domains`);
let domain = domains.find((d) => d.name === domainName);
if (!domain) domain = await call("POST", `/orgs/${org.id}/domains`, { name: domainName });
if (!domain.verified) domain = await call("POST", `/orgs/${org.id}/domains/${domain.id}/check`);
if (!domain.verified) {
  console.log(`\n${domainName} isn't verified yet. Publish these DNS records, wait a few minutes, then run this again:\n`);
  for (const r of domain.records) console.log(`  ${r.type.padEnd(4)} ${r.host}${r.priority ? `  (priority ${r.priority})` : ""}\n       ${r.value}\n`);
  process.exit(1);
}
const failing = (domain.lastCheck ?? []).filter((c) => c.id !== "mx" && c.status !== "pass");
if (failing.length) console.log(`Warning: ${failing.map((c) => `${c.id.toUpperCase()}: ${c.message}`).join(" | ")}\nMail may land in spam until these pass.\n`);

const allowedIps = (env.KEY_ALLOWED_IPS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
let moduleId, key, secret = null;
if (!product.module) {
  let existingModuleId;
  if (env.ADOPT_MODULE) {
    const m = (await call("GET", `/orgs/${org.id}/modules`)).find((x) => x.slug === env.ADOPT_MODULE);
    if (!m) { console.error(`No module called "${env.ADOPT_MODULE}".`); process.exit(1); }
    existingModuleId = m.id;
  }
  const r = await call("POST", `/orgs/${org.id}/sampledge/${product.id}/connect`, {
    fromEmail: from, ...(env.FROM_NAME ? { fromName: env.FROM_NAME } : {}),
    ...(env.HOURLY_LIMIT ? { hourlyLimit: Number(env.HOURLY_LIMIT) } : {}), ...(env.DAILY_LIMIT ? { dailyLimit: Number(env.DAILY_LIMIT) } : {}),
    ...(existingModuleId ? { existingModuleId } : {}), key: { allowedIps }, ...(env.WEBHOOK_URL ? { webhookUrl: env.WEBHOOK_URL } : {}),
  });
  moduleId = r.module.id; key = r.key.key; secret = r.webhookSecret;
  console.log(`Connected ${product.name} as module ${r.module.slug}. Templates added: ${r.installedTemplates.join(", ") || "none"}.`);
  if (r.module.redact_bodies) console.log("Enhanced privacy is on: message bodies are erased once each message is finished.");
} else {
  moduleId = product.module.id;
  console.log(`${product.name} is already connected as module ${product.module.slug}; creating a new key.`);
  const sync = await call("POST", `/orgs/${org.id}/sampledge/${product.id}/templates/sync`, {});
  if (sync.changed.length) console.log(`Templates added: ${sync.changed.join(", ")}.`);
  key = (await call("POST", `/orgs/${org.id}/modules/${moduleId}/keys`, { name: `${product.id} ${new Date().toISOString().slice(0, 10)}`, allowedIps })).key;
  if (env.WEBHOOK_URL) secret = (await call("PUT", `/orgs/${org.id}/modules/${moduleId}/webhook`, { url: env.WEBHOOK_URL })).secret;
}

console.log(`\nAdd these to ${product.name}'s environment (shown once; store them as secrets, never in a repository):\n`);
console.log(`SAMPMAIL_API_URL=${env.SAMPMAIL_API.replace(/\/+$/, "")}`);
console.log(`SAMPMAIL_API_KEY=${key}`);
if (secret) console.log(`SAMPMAIL_WEBHOOK_SECRET=${secret}`);
console.log(`\nIntegration guide: docs/sampledge/${product.id}.md`);
console.log(`Revoke old keys in Transactional Emails → ${product.name} → Keys once the new one is deployed.`);
