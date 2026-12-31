import { test } from "node:test";
import assert from "node:assert/strict";
import { recommend, type WizardAnswers } from "../../src/servers/recommend.js";

const base: WizardAnswers = {
  name: "MX 1", kind: "dedicated", hosting: "hetzner", region: "eu-central", purpose: "mailboxes", users: 200, emailsPerDay: 2000, storageGb: 500, domains: ["acme.example"],
  security: { clamav: true, pop3: false, mtaSts: "enforce", dnsblChecks: true, backupKeepDays: 14 }, hostname: "mx1.acme.example", ipv4: "203.0.113.10", sshPort: 22, sshUser: "root",
};

test("mailbox server: sized for storage and people, with MX records and no warm-up", () => {
  const r = recommend(base, { spfInclude: "_spf.mail.example.com" });
  assert.deepEqual(r.minimum, { cpu: 2, ramGb: 4, diskGb: 520 });
  assert.ok(r.recommended.diskGb > 650 && r.recommended.ramGb >= 5);
  assert.ok(r.dns.some((d) => d.type === "MX" && d.value === "10 mx1.acme.example"));
  assert.ok(r.dns.some((d) => d.type === "PTR" && d.host === "203.0.113.10"));
  assert.equal(r.warmup, null);
  assert.equal(r.ansible.clamav_enabled, true);
});

test("marketing on a shared server: warned, warm-up plan up to the daily volume, gentler per-destination concurrency", () => {
  const r = recommend({ ...base, kind: "shared", purpose: "marketing", emailsPerDay: 200_000, security: { ...base.security, clamav: false } }, { spfInclude: "_spf.x" });
  assert.ok(r.notes.some((n) => /shared server/.test(n)));
  assert.ok(r.notes.some((n) => /ClamAV/.test(n)));
  assert.equal(r.ansible.smtp_destination_concurrency_limit, 5);
  assert.equal(r.warmup![0].maxPerDay, 1000);
  assert.equal(r.warmup!.at(-1)!.maxPerDay, 200_000);
  assert.ok(r.warmup!.every((s, i, a) => i === 0 || s.maxPerDay > a[i - 1].maxPerDay));
  assert.ok(!r.dns.some((d) => d.type === "MX"));
  assert.ok(r.dns.some((d) => d.type === "TXT" && d.value.includes("include:_spf.x")));
});

test("SPF without a shared record names the new server too", () => {
  const r = recommend({ ...base, purpose: "all", extraIpv4: ["203.0.113.11"] }, { spfInclude: "a:mail.example.com" });
  assert.ok(r.dns.some((d) => d.type === "TXT" && d.value === "v=spf1 a mx a:mail.example.com a:mx1.acme.example ip4:203.0.113.11 ~all"));
  const same = recommend({ ...base, purpose: "all" }, { spfInclude: base.ipv4 });
  assert.ok(same.dns.some((d) => d.type === "TXT" && d.value === "v=spf1 a mx a:mx1.acme.example ~all"), "its own address isn't repeated as ip4:");
});
