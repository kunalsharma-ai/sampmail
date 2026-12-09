#!/usr/bin/env node
/**
 * Sets up a Sampledge module on SampMail Core and prints the settings the module needs.
 * Safe to run again: an existing module is reused; each run creates one new API key.
 *
 *   SAMPMAIL_API=https://core-api.yourdomain ADMIN_EMAIL=… ADMIN_PASSWORD=… [ADMIN_MFA_CODE=123456] \
 *   ORG=frequent-research MODULE_SLUG=mfr-otp MODULE_NAME="MyFrequentRewards OTP" \
 *   FROM_EMAIL=verify@myfrequentrewards.com FROM_NAME="My Frequent Rewards" \
 *   [HOURLY_LIMIT=5000] [DAILY_LIMIT=50000] [WEBHOOK_URL=https://…] [KEY_ALLOWED_IPS=203.0.113.10/32,…] \
 *   node scripts/pilot-setup.mjs
 */
const env = process.env;
const need = (k) => { if (!env[k]) { console.error(`Set ${k}.`); process.exit(2); } return env[k]; };
const API = need("SAMPMAIL_API").replace(/\/+$/, "") + "/v1";
let token = null;

async function call(method, path, body) {
  const res = await fetch(API + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => null);
  if (!res.ok) { const e = new Error(`${method} ${path}: ${res.status} ${data?.message ?? ""}`); e.status = res.status; e.data = data; throw e; }
  return data;
}

const login = await call("POST", "/auth/login", { email: need("ADMIN_EMAIL"), password: need("ADMIN_PASSWORD") });
token = login.token;
if (login.mfaRequired) await call("POST", "/auth/mfa/verify", { code: need("ADMIN_MFA_CODE") });

const me = await call("GET", "/me");
const org = me.organisations.find((o) => o.slug === need("ORG") || o.id === env.ORG);
if (!org) { console.error(`You're not a member of an organisation called "${env.ORG}". Yours: ${me.organisations.map((o) => o.slug).join(", ") || "none"}`); process.exit(1); }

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

const slug = need("MODULE_SLUG");
let mod = (await call("GET", `/orgs/${org.id}/modules`)).find((m) => m.slug === slug);
if (!mod) {
  mod = await call("POST", `/orgs/${org.id}/modules`, {
    slug, name: need("MODULE_NAME"), fromEmail: from, fromName: need("FROM_NAME"),
    hourlyLimit: Number(env.HOURLY_LIMIT ?? 5000), dailyLimit: Number(env.DAILY_LIMIT ?? 50000),
  });
  console.log(`Created module ${slug}.`);
} else console.log(`Module ${slug} already exists; reusing it.`);

const key = await call("POST", `/orgs/${org.id}/modules/${mod.id}/keys`, {
  name: `${slug} ${new Date().toISOString().slice(0, 10)}`,
  allowedIps: (env.KEY_ALLOWED_IPS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
});
let secret = null;
if (env.WEBHOOK_URL) secret = (await call("PUT", `/orgs/${org.id}/modules/${mod.id}/webhook`, { url: env.WEBHOOK_URL })).secret;

console.log(`\nAdd these to the module's environment (shown once; store them as secrets):\n`);
console.log(`SAMPMAIL_API_URL=${env.SAMPMAIL_API.replace(/\/+$/, "")}`);
console.log(`SAMPMAIL_API_KEY=${key.key}`);
if (secret) console.log(`SAMPMAIL_WEBHOOK_SECRET=${secret}`);
console.log(`\nRevoke old keys in Developer Centre once the new one is deployed.`);
