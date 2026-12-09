import { test } from "node:test";
import assert from "node:assert/strict";
import { base32Decode, base32Encode, hotp, otpauthUri, stepAt, verifyTotp } from "../../src/crypto/totp.js";
import { hashPassword, passwordProblem, verifyPassword } from "../../src/crypto/password.js";
import { open, seal } from "../../src/crypto/secretbox.js";
import { randomBytes } from "node:crypto";

test("TOTP matches the RFC 6238 SHA-1 test vectors", () => {
  const key = Buffer.from("12345678901234567890");
  const vectors: [number, string][] = [[59, "94287082"], [1111111109, "07081804"], [1111111111, "14050471"], [1234567890, "89005924"], [2000000000, "69279037"], [20000000000, "65353130"]];
  for (const [t, want] of vectors) assert.equal(hotp(key, stepAt(t), 8), want, `t=${t}`);
});

test("base32 round-trips and matches RFC 4648", () => {
  assert.equal(base32Encode(Buffer.from("foobar")), "MZXW6YTBOI");
  assert.equal(base32Decode("MZXW6YTBOI").toString(), "foobar");
  const b = randomBytes(20);
  assert.deepEqual(base32Decode(base32Encode(b)), b);
});

test("verifyTotp accepts ±1 step and refuses replays", () => {
  const secret = base32Encode(Buffer.from("12345678901234567890"));
  const now = 1_765_300_000;
  const step = stepAt(now);
  const code = hotp(base32Decode(secret), step);
  assert.equal(verifyTotp(secret, code, now), step);
  assert.equal(verifyTotp(secret, hotp(base32Decode(secret), step - 1), now), step - 1);
  assert.equal(verifyTotp(secret, hotp(base32Decode(secret), step - 2), now), null, "two steps old is too old");
  assert.equal(verifyTotp(secret, code, now, step), null, "same step twice is a replay");
  assert.equal(verifyTotp(secret, "12345", now), null);
  assert.match(otpauthUri(secret, "a@b.com"), /^otpauth:\/\/totp\/SampMail%3Aa%40b\.com\?secret=/);
});

test("passwords hash with a salt and verify", async () => {
  const h1 = await hashPassword("correct horse battery");
  const h2 = await hashPassword("correct horse battery");
  assert.notEqual(h1, h2);
  assert.ok(await verifyPassword("correct horse battery", h1));
  assert.equal(await verifyPassword("correct horse batterY", h1), false);
  assert.equal(await verifyPassword("x", "not-a-hash"), false);
  assert.equal(passwordProblem("short"), "Use at least 10 characters.");
  assert.equal(passwordProblem("1234567890"), "Don't use only numbers.");
  assert.equal(passwordProblem("a long enough passphrase"), null);
});

test("secretbox encrypts, authenticates and binds to context", () => {
  const key = randomBytes(32);
  const s = seal(key, "dkim-private-key", "dkim:example.com");
  assert.ok(!s.includes("dkim-private-key"));
  assert.equal(open(key, s, "dkim:example.com"), "dkim-private-key");
  assert.throws(() => open(key, s, "dkim:other.com"), "wrong context must fail");
  assert.throws(() => open(randomBytes(32), s, "dkim:example.com"), "wrong key must fail");
  const parts = s.split(".");
  parts[3] = Buffer.from("tampered").toString("base64url");
  assert.throws(() => open(key, parts.join("."), "dkim:example.com"), "tampering must fail");
});
