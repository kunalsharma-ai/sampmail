import { test } from "node:test";
import assert from "node:assert/strict";
import { checkAll, checkDkim, checkDmarc, checkMx, checkOwnership, checkSpf, dmarcReportPermission, mergeSpf, recordsFor, spfTerm, type DomainDnsSpec } from "../../src/domains/dns-checker.js";
import { FakeDns } from "../fake-dns.js";

const spec: DomainDnsSpec = {
  domain: "example.in", verificationToken: "tok123", dkimSelector: "sm202612", dkimPublicKey: "MIIBIjANBgkqh+KEY/abc==",
  spfInclude: "_spf.mail.example.com", mxHosts: ["mx1.mail.example.com", "mx2.mail.example.com"], dmarcReportTo: "dmarc@mail.example.com",
};

function publishAll(dns: FakeDns) {
  for (const r of recordsFor(spec)) {
    if (r.type === "TXT") dns.txt.set(r.host, [...(dns.txt.get(r.host) ?? []), [r.value]]);
    else dns.mx.set(r.host, [...(dns.mx.get(r.host) ?? []), { exchange: r.value + ".", priority: r.priority! }]);
  }
}

test("a fully configured domain passes every check", async () => {
  const dns = new FakeDns();
  publishAll(dns);
  dns.txt.set("example.in", [["google-site-verification=xyz"], ...dns.txt.get("example.in")!]);
  const res = await checkAll(dns, spec);
  assert.deepEqual(res.map((r) => [r.id, r.status]), [["ownership", "pass"], ["spf", "pass"], ["dkim", "pass"], ["dmarc", "pass"], ["mx", "pass"]]);
});

test("an empty domain fails with fixes, and MX is only a warning", async () => {
  const res = await checkAll(new FakeDns(), spec);
  const by = Object.fromEntries(res.map((r) => [r.id, r]));
  for (const id of ["ownership", "spf", "dkim", "dmarc"]) { assert.equal(by[id].status, "fail", id); assert.ok(by[id].fix, `${id} has a fix`); }
  assert.equal(by.mx.status, "warn");
});

test("a lookup timeout is a warning, never a fake pass or a hard fail", async () => {
  const dns = new FakeDns();
  dns.broken.add("_sampmail.example.in");
  const r = await checkOwnership(dns, spec);
  assert.equal(r.status, "warn");
  assert.match(r.message, /temporary/);
});

test("SPF: multiple records, +all, missing include and ?all", async () => {
  const dns = new FakeDns();
  dns.txt.set("example.in", [["v=spf1 include:_spf.mail.example.com ~all"], ["v=spf1 -all"]]);
  assert.match((await checkSpf(dns, spec)).message, /several SPF/);
  dns.txt.set("example.in", [["v=spf1 include:_spf.mail.example.com +all"]]);
  assert.match((await checkSpf(dns, spec)).message, /\+all/);
  dns.txt.set("example.in", [["v=spf1 include:_spf.google.com ~all"]]);
  assert.match((await checkSpf(dns, spec)).message, /doesn't include SampMail/);
  dns.txt.set("example.in", [["v=spf1 include:_spf.mail.example.com ?all"]]);
  assert.equal((await checkSpf(dns, spec)).status, "warn");
});

test("DKIM: long keys split into chunks are joined; a wrong key fails", async () => {
  const dns = new FakeDns();
  const host = "sm202612._domainkey.example.in";
  dns.txt.set(host, [["v=DKIM1; k=rsa; p=MIIBIjANBgkqh+", "KEY/abc=="]]);
  assert.equal((await checkDkim(dns, spec)).status, "pass");
  dns.txt.set(host, [["v=DKIM1; k=rsa; p=OTHERKEY"]]);
  assert.match((await checkDkim(dns, spec)).message, /doesn't match/);
});

test("DMARC: p=none warns, missing policy fails, reject passes", async () => {
  const dns = new FakeDns();
  dns.txt.set("_dmarc.example.in", [["v=DMARC1; p=none; rua=mailto:x@y.z"]]);
  assert.equal((await checkDmarc(dns, spec)).status, "warn");
  dns.txt.set("_dmarc.example.in", [["v=DMARC1; rua=mailto:x@y.z"]]);
  assert.equal((await checkDmarc(dns, spec)).status, "fail");
  dns.txt.set("_dmarc.example.in", [["v=DMARC1; p=reject"]]);
  assert.equal((await checkDmarc(dns, spec)).status, "pass");
});

test("MX: mixed providers warn", async () => {
  const dns = new FakeDns();
  dns.mx.set("example.in", [{ exchange: "mx1.mail.example.com", priority: 10 }, { exchange: "aspmx.l.google.com", priority: 20 }]);
  const r = await checkMx(dns, spec);
  assert.equal(r.status, "warn");
  assert.match(r.message, /some elsewhere/);
});

test("SPF can name the sending server, and DMARC needs no report address", async () => {
  const direct: DomainDnsSpec = { ...spec, spfInclude: "a:mail.example.com", dmarcReportTo: null };
  const value = (purpose: string) => recordsFor(direct).find((r) => r.purpose === purpose)!.value;
  assert.equal(value("spf"), "v=spf1 a:mail.example.com ~all");
  assert.equal(value("dmarc"), "v=DMARC1; p=quarantine; adkim=r; aspf=r");
  const dns = new FakeDns();
  assert.match((await checkDmarc(dns, direct)).fix!, /p=quarantine$/);
  dns.txt.set("example.in", [["v=spf1 include:_spf.google.com ~all"]]);
  assert.match((await checkSpf(dns, direct)).fix!, /^Add a:mail\.example\.com before/);
  dns.txt.set("example.in", [["v=spf1 include:_spf.google.com A:Mail.Example.com ~all"]]);
  assert.equal((await checkSpf(dns, direct)).status, "pass");
});

test("DMARC reports to another domain need that domain's permission", () => {
  assert.deepEqual(dmarcReportPermission("acme.in", "reports@fr.example"), { type: "TXT", host: "acme.in._report._dmarc.fr.example", value: "v=DMARC1" });
  for (const same of [null, "d@acme.in", "d@mail.acme.in"]) assert.equal(dmarcReportPermission("acme.in", same), null);
  assert.equal(dmarcReportPermission("mail.acme.in", "d@acme.in"), null);
  assert.ok(dmarcReportPermission("acme.in", "d@notacme.in"), "a similar name is another domain");
});

test("an IP as SampMail's sending address becomes ip4:/ip6:, and a found SPF record is merged, not replaced", async () => {
  assert.equal(spfTerm("185.174.255.138"), "ip4:185.174.255.138");
  assert.equal(spfTerm("203.0.113.0/24"), "ip4:203.0.113.0/24");
  assert.equal(spfTerm("2001:db8::25"), "ip6:2001:db8::25");
  assert.equal(spfTerm("_spf.mail.example.com"), "include:_spf.mail.example.com");
  assert.equal(spfTerm("a:mail.example.com"), "a:mail.example.com");
  assert.equal(mergeSpf("v=spf1 include:zohomail.in +a +mx +ip4:13.126.179.159 ~all", "ip4:185.174.255.138"),
    "v=spf1 include:zohomail.in +a +mx +ip4:13.126.179.159 ip4:185.174.255.138 ~all");
  assert.equal(mergeSpf("v=spf1 include:x.example redirect=_spf.example", "ip4:192.0.2.1"), "v=spf1 include:x.example ip4:192.0.2.1 redirect=_spf.example");
  assert.equal(mergeSpf("v=spf1 mx", "ip4:192.0.2.1"), "v=spf1 mx ip4:192.0.2.1 ~all");

  const dns = new FakeDns();
  const ipSpec = { ...spec, spfInclude: "185.174.255.138" };
  assert.equal(recordsFor(ipSpec).find((r) => r.purpose === "spf")?.value, "v=spf1 ip4:185.174.255.138 ~all");
  dns.txt.set(ipSpec.domain, [["v=spf1 include:zohomail.in +a +mx +ip4:13.126.179.159 ~all"]]);
  const c = await checkSpf(dns, ipSpec);
  assert.equal(c.status, "fail");
  assert.equal(c.suggested, "v=spf1 include:zohomail.in +a +mx +ip4:13.126.179.159 ip4:185.174.255.138 ~all");
  dns.txt.set(ipSpec.domain, [["v=spf1 include:zohomail.in +ip4:185.174.255.138 ~all"]]);
  assert.equal((await checkSpf(dns, ipSpec)).status, "pass");
});
