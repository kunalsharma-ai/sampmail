/** PGP/MIME against GnuPG: what SampMail signs and encrypts, gpg accepts, and the other way round. */
import { before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as openpgp from "openpgp";
import { autocryptHeader, generate, openPgp, protectPgp, readAutocrypt } from "../../src/webmail/pgp.js";
import { splitMessage } from "../../src/webmail/smime.js";

const hasGpg = (() => { try { execFileSync("gpg", ["--version"], { stdio: "ignore" }); return true; } catch { return false; } })();
const skip = !hasGpg && "gpg not installed";
const home = mkdtempSync(join(tmpdir(), "pgp-"));
const gpg = (args: string[], input?: string | Buffer) => execFileSync("gpg", ["--homedir", home, "--batch", "--yes", "--pinentry-mode", "loopback", "--passphrase", "", "--trust-model", "always", ...args], { input, stdio: ["pipe", "pipe", "pipe"] });
const gpgAll = (args: string[], input?: string | Buffer) => { const r = spawnSync("gpg", ["--homedir", home, "--batch", "--yes", "--pinentry-mode", "loopback", "--passphrase", "", "--trust-model", "always", ...args], { input }); return { out: r.stdout.toString(), err: r.stderr.toString(), failed: r.status !== 0 }; };
const ADDR = "anita@frequentresearch.example", RAVI = "ravi@client.example";
const RAW = Buffer.from(`From: Anita <${ADDR}>\r\nTo: ${RAVI}\r\nSubject: Quote\r\nMessage-ID: <q1@frequentresearch.example>\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\nThe quote is ₹4,200 per panel.\r\nFrom the desk of Anita.\r\n`);
let anita: openpgp.PrivateKey;
let raviPub: openpgp.Key;

/** The two parts of a multipart body, exactly as sent. */
function parts(raw: Buffer) {
  const s = raw.toString("binary");
  const b = /boundary="([^"]+)"/.exec(s)![1];
  const body = splitMessage(s).body;
  const [, first, second] = body.split(`--${b}`);
  return { first: first.slice(2, -2), second: splitMessage(second.slice(2, -2)).body };
}

before(async () => {
  anita = await generate("Anita Rao", ADDR);
  if (!hasGpg) return;
  gpg(["--quick-gen-key", `Ravi <${RAVI}>`, "ed25519", "sign", "never"]);
  const fpr = /fpr:+([0-9A-F]{40})/.exec(gpg(["--with-colons", "--list-keys", RAVI]).toString())![1];
  gpg(["--quick-add-key", fpr, "cv25519", "encr", "never"]);
  raviPub = await openpgp.readKey({ armoredKey: gpg(["--armor", "--export", RAVI]).toString() });
  gpg(["--import"], anita.toPublic().armor());
});

test("signed by SampMail, verified by gpg; tampering is caught", { skip }, async () => {
  const signed = await protectPgp(RAW, { sign: anita });
  assert.match(signed.toString(), /^Subject: Quote/m);
  assert.match(signed.toString(), /multipart\/signed; micalg=pgp-sha\d+; protocol="application\/pgp-signature"/);
  const p = parts(signed);
  writeFileSync(join(home, "data"), Buffer.from(p.first, "binary")); writeFileSync(join(home, "data.asc"), p.second);
  assert.match(gpgAll(["--status-fd", "2", "--verify", join(home, "data.asc"), join(home, "data")]).err, /GOODSIG/);
  writeFileSync(join(home, "data"), Buffer.from(p.first.replace("4,200", "9,200"), "binary"));
  assert.ok(gpgAll(["--verify", join(home, "data.asc"), join(home, "data")]).failed);
});

test("signed and encrypted by SampMail, opened by gpg (and by SampMail for the Sent copy)", { skip }, async () => {
  const both = await protectPgp(RAW, { sign: anita, encryptTo: [raviPub, anita.toPublic()] });
  const s = both.toString();
  assert.match(s, /multipart\/encrypted; protocol="application\/pgp-encrypted"/); assert.doesNotMatch(s, /4,200/);
  const r = gpgAll(["--status-fd", "2", "--decrypt"], Buffer.from(parts(both).second));
  assert.match(r.out, /The quote is ₹4,200 per panel/); assert.match(r.out, /^Content-Type: text\/plain/m);
  assert.match(r.err, /GOODSIG/);
  const mine = await openPgp(both, { own: anita, peer: async (a) => (a === ADDR ? anita.toPublic() : null) });
  assert.deepEqual({ ...mine.pgp, fingerprint: undefined }, { signed: true, encrypted: true, valid: true, signer: ADDR, fingerprint: undefined });
  assert.match(mine.source.toString(), /^Subject: Quote/m); assert.match(mine.source.toString(), /₹4,200 per panel/);
});

test("PGP/MIME from gpg: decrypted and checked; unknown and wrong keys are said plainly", { skip }, async () => {
  const entity = "Content-Type: text/plain; charset=utf-8\r\n\r\nPanel moved to Monday.\r\n";
  const armored = gpg(["--armor", "--sign", "--encrypt", "--local-user", RAVI, "--recipient", ADDR], entity).toString();
  const b = "pgpboundary1";
  const msg = Buffer.from(`From: Ravi <${RAVI}>\r\nTo: ${ADDR}\r\nSubject: Moved\r\nMIME-Version: 1.0\r\nContent-Type: multipart/encrypted; protocol="application/pgp-encrypted"; boundary="${b}"\r\n\r\n--${b}\r\nContent-Type: application/pgp-encrypted\r\n\r\nVersion: 1\r\n\r\n--${b}\r\nContent-Type: application/octet-stream\r\n\r\n${armored.replace(/\r?\n/g, "\r\n")}\r\n--${b}--\r\n`);
  const ok = await openPgp(msg, { own: anita, peer: async (a) => (a === RAVI ? raviPub : null) });
  assert.equal(ok.pgp?.encrypted, true); assert.equal(ok.pgp?.valid, true); assert.equal(ok.pgp?.signer, RAVI);
  assert.match(ok.source.toString(), /Panel moved to Monday/); assert.match(ok.source.toString(), /^Subject: Moved/m);

  const unknown = await openPgp(msg, { own: anita, peer: async () => null });
  assert.match(unknown.source.toString(), /Panel moved/); assert.equal(unknown.pgp?.valid, undefined); assert.match(unknown.pgp!.problem!, /doesn't have/);

  const noKey = await openPgp(msg, { own: null, peer: async () => raviPub });
  assert.match(noKey.pgp!.problem!, /Add your PGP key/);
  const other = await generate("", ADDR);
  const wrong = await openPgp(msg, { own: other, peer: async () => raviPub });
  assert.match(wrong.pgp!.problem!, /different PGP key|couldn't be opened/);

  // Detached signature (multipart/signed) from gpg; then the same with the text changed.
  writeFileSync(join(home, "entity"), entity);
  const sig = gpg(["--armor", "--detach-sign", "--local-user", RAVI, "--digest-algo", "SHA256", "--output", "-", join(home, "entity")]).toString();
  const signed = (body: string) => Buffer.from(`From: ${RAVI}\r\nSubject: S\r\nMIME-Version: 1.0\r\nContent-Type: multipart/signed; micalg=pgp-sha256; protocol="application/pgp-signature"; boundary="${b}"\r\n\r\n--${b}\r\n${body}\r\n--${b}\r\nContent-Type: application/pgp-signature\r\n\r\n${sig.replace(/\r?\n/g, "\r\n")}\r\n--${b}--\r\n`);
  const good = await openPgp(signed(entity.replace(/\r\n$/, "")), { own: null, peer: async () => raviPub });
  // gpg signed "entity" including its last CRLF; the MIME part ends before the CRLF that belongs to the boundary.
  const goodExact = await openPgp(signed(entity), { own: null, peer: async () => raviPub });
  assert.ok(good.pgp?.valid === true || goodExact.pgp?.valid === true);
  const bad = await openPgp(signed(entity.replace("Monday", "Friday")), { own: null, peer: async () => raviPub });
  assert.equal(bad.pgp?.valid, false);
});

test("Autocrypt: the header carries the key, and only counts for the address it names", async () => {
  const h = autocryptHeader(ADDR, anita);
  assert.match(h, /^Autocrypt: addr=anita@frequentresearch\.example; prefer-encrypt=mutual;\r\n keydata=[A-Za-z0-9+/]/);
  assert.ok(h.split("\r\n").every((l) => l.length <= 78));
  const header = h.slice("Autocrypt:".length);
  const key = await readAutocrypt(header, ADDR);
  assert.equal(key?.getFingerprint(), anita.getFingerprint());
  assert.equal(key?.isPrivate(), false);
  assert.equal(await readAutocrypt(header, "mallory@evil.example"), null);
  const sent = await protectPgp(RAW, { autocrypt: h });
  assert.match(sent.toString(), /^Autocrypt: addr=/m); assert.match(sent.toString(), /₹4,200/);
});

test("a key made by SampMail can be read back by gpg", { skip }, () => {
  const out = gpg(["--with-colons", "--list-keys", ADDR]).toString();
  assert.match(out, /uid:.*Anita Rao <anita@frequentresearch\.example>/);
  assert.match(out, /sub:[^\n]*:18:/); // ECDH (cv25519) encryption subkey
  readFileSync; // keep import used when gpg is missing
});
