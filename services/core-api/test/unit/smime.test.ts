/** S/MIME against OpenSSL: what SampMail signs and encrypts, OpenSSL accepts, and the other way round. */
import { before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { X509Certificate } from "node:crypto";
import forge from "node-forge";
import { chainsToRoot, parseP12, protect, SmimeService, verifyDetached, splitMessage } from "../../src/webmail/smime.js";

const hasOpenssl = (() => { try { execFileSync("openssl", ["version"], { stdio: "ignore" }); return true; } catch { return false; } })();
const skip = !hasOpenssl && "openssl not installed";
const dir = mkdtempSync(join(tmpdir(), "smime-"));
const ossl = (args: string[], input?: string | Buffer) => execFileSync("openssl", args, { cwd: dir, input, stdio: ["pipe", "pipe", "pipe"] });
const ADDR = "anita@frequentresearch.example";
const RAW = Buffer.from(`From: Anita <${ADDR}>\r\nTo: ravi@client.example\r\nSubject: Quote\r\nMessage-ID: <q1@frequentresearch.example>\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 7bit\r\n\r\nThe quote is 4,200 per panel.\r\nFrom the desk of Anita.\r\n`);
let p12 = "";

before(() => {
  if (!hasOpenssl) return;
  const cnf = "[req]\ndistinguished_name=dn\n[dn]\n[ca]\nbasicConstraints=critical,CA:true\nkeyUsage=keyCertSign,cRLSign\n[user]\nsubjectAltName=email:" + ADDR + "\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=emailProtection\n";
  writeFileSync(join(dir, "o.cnf"), cnf);
  ossl(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-days", "30", "-subj", "/CN=Test CA", "-config", "o.cnf", "-extensions", "ca"]);
  ossl(["req", "-newkey", "rsa:2048", "-nodes", "-keyout", "user.key", "-out", "user.csr", "-subj", `/CN=Anita Rao/emailAddress=${ADDR}`, "-config", "o.cnf"]);
  ossl(["x509", "-req", "-in", "user.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", "user.pem", "-days", "30", "-extfile", "o.cnf", "-extensions", "user"]);
  ossl(["pkcs12", "-export", "-in", "user.pem", "-inkey", "user.key", "-certfile", "ca.pem", "-out", "user.p12", "-passout", "pass:p12 secret", "-legacy"]);
  p12 = readFileSync(join(dir, "user.p12")).toString("base64");
});

test("opens a .p12 with its password, refuses a wrong one", { skip }, () => {
  assert.throws(() => parseP12(p12, "wrong"), (e: any) => e.getResponse().fields[0].field === "passphrase");
  const { leaf, chain } = parseP12(p12, "p12 secret");
  assert.match(forge.pki.certificateToPem(leaf), /BEGIN CERTIFICATE/);
  assert.equal(chain.length, 1);
});

test("signed by SampMail, verified by OpenSSL; signed and encrypted, opened by OpenSSL", { skip }, () => {
  const p = parseP12(p12, "p12 secret"); const own = { key: p.key, cert: p.leaf, chain: p.chain };
  const signed = protect(RAW, { sign: own });
  assert.match(signed.toString(), /^Subject: Quote/m); assert.match(signed.toString(), /multipart\/signed/);
  writeFileSync(join(dir, "signed.eml"), signed);
  const out = ossl(["cms", "-verify", "-in", "signed.eml", "-CAfile", "ca.pem"]).toString();
  assert.match(out, /The quote is 4,200 per panel/);

  const both = protect(RAW, { sign: own, encryptTo: [own.cert] });
  assert.match(both.toString(), /smime-type=enveloped-data/); assert.doesNotMatch(both.toString(), /4,200/);
  writeFileSync(join(dir, "enc.eml"), both);
  const inner = ossl(["cms", "-decrypt", "-in", "enc.eml", "-recip", "user.pem", "-inkey", "user.key"]);
  writeFileSync(join(dir, "inner.eml"), inner);
  assert.match(ossl(["cms", "-verify", "-in", "inner.eml", "-CAfile", "ca.pem"]).toString(), /4,200 per panel/);
});

test("signed and encrypted by OpenSSL, checked and opened by SampMail; tampering is caught", { skip }, async () => {
  writeFileSync(join(dir, "entity.txt"), "Content-Type: text/plain\r\n\r\nPanel moved to Monday.\r\n");
  const signed = ossl(["cms", "-sign", "-in", "entity.txt", "-signer", "user.pem", "-inkey", "user.key", "-certfile", "ca.pem", "-text", "-from", ADDR, "-to", "ravi@client.example", "-subject", "Moved"]);
  const own = parseP12(p12, "p12 secret");
  const saved: any[] = [];
  const svc = new SmimeService({ query: async (_q: string, p: unknown[]) => { saved.push(p); return { rows: [], rowCount: 1 }; }, one: async () => undefined } as any);
  (svc as any).own = async () => ({ key: own.key, cert: own.leaf, chain: own.chain });
  const r = await svc.openIncoming({ mailboxId: "m1", password: "x" }, signed);
  assert.deepEqual({ signed: r.smime!.signed, valid: r.smime!.valid, signer: r.smime!.signer }, { signed: true, valid: true, signer: ADDR });
  assert.equal(r.smime!.trusted, false, "test CA isn't a public root");
  assert.match(r.source.toString(), /Panel moved to Monday/); assert.doesNotMatch(r.source.toString(), /pkcs7-signature/);
  assert.equal(saved.length, 1, "the sender's certificate is remembered");

  const tampered = Buffer.from(signed.toString("binary").replace("Monday", "Friday"), "binary");
  const t = await svc.openIncoming({ mailboxId: "m1", password: "x" }, tampered);
  assert.equal(t.smime!.valid, false); assert.match(t.smime!.problem!, /changed after it was signed/);

  writeFileSync(join(dir, "signed.eml"), signed);
  const enc = ossl(["cms", "-encrypt", "-in", "signed.eml", "-aes256", "-from", ADDR, "-to", ADDR, "-subject", "Moved", "user.pem"]);
  const e = await svc.openIncoming({ mailboxId: "m1", password: "x" }, enc);
  assert.deepEqual({ encrypted: e.smime!.encrypted, signed: e.smime!.signed, valid: e.smime!.valid }, { encrypted: true, signed: true, valid: true });
  assert.match(e.source.toString(), /Panel moved to Monday/);
});

test("trust: chains to a given root, not otherwise; a signature by someone else isn't valid for the sender", { skip }, () => {
  const leaf = new X509Certificate(readFileSync(join(dir, "user.pem")));
  const ca = new X509Certificate(readFileSync(join(dir, "ca.pem")));
  assert.equal(chainsToRoot(leaf, []), false);
  assert.equal(chainsToRoot(leaf, [], new Date(), [ca]), true);
  assert.equal(chainsToRoot(leaf, [], new Date(Date.now() + 90 * 864e5), [ca]), false, "expired by then");
  const p = parseP12(p12, "p12 secret");
  const signed = protect(RAW, { sign: { key: p.key, cert: p.leaf, chain: p.chain } }).toString("binary");
  const { body } = splitMessage(signed);
  const b = /boundary="([^"]+)"/.exec(signed)![1];
  const first = body.slice(body.indexOf(`--${b}\r\n`) + b.length + 4, body.indexOf(`\r\n--${b}`, body.indexOf(`--${b}\r\n`) + 1));
  const sig = forge.util.decode64(splitMessage(body.split(`--${b}`)[2]).body.replace(/\s+/g, ""));
  assert.equal(verifyDetached(first, sig).valid, true);
  assert.equal(verifyDetached(first.replace("4,200", "9,900"), sig).valid, false);
});
