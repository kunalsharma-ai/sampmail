import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { hashMailboxPassword, sha512Crypt, verifySha512Crypt } from "../../src/crypto/sha512-crypt.js";

const has = (cmd: string, args: string[]) => { try { execFileSync(cmd, args, { stdio: "ignore" }); return true; } catch { return false; } };

test("matches the published SHA512-CRYPT test vectors", () => {
  // From Ulrich Drepper's specification (sha-crypt.txt).
  assert.equal(sha512Crypt("Hello world!", "saltstring"), "$6$saltstring$svn8UoSVapNtMuq1ukKS4tPQd8iKwSMHWjl/O817G3uBnIFNjnQJuesI68u4OTLiBFdcbYEdFCoEOfaS35inz1");
  assert.equal(sha512Crypt("Hello world!", "saltstringsaltstring", 10000), "$6$rounds=10000$saltstringsaltst$OW1/O6BYHV6BcXZu8QVeXbDWra3Oeqh0sbHbbMCVNSnCM/UrjmM0Dp8vOuZeHBy/YTBmSK6H9qs/y3RnOaw5v.");
  assert.match(sha512Crypt("x", "s", 10), /^\$6\$rounds=1000\$s\$/, "rounds below 1000 are raised to 1000");
});

test("agrees with the system crypt(3) for custom rounds", { skip: !has("perl", ["-v"]) && "perl not installed" }, () => {
  for (const [pw, salt, rounds] of [["Hello world!", "abc", 1000], ["mailbox ✓", "AbCdEfGh12345678", 100000]] as const) {
    const want = execFileSync("perl", ["-e", "print crypt($ARGV[0], $ARGV[1])", pw, `$6$rounds=${rounds}$${salt}$`]).toString();
    assert.equal(sha512Crypt(pw, salt, rounds), want);
  }
});

test("agrees with openssl, including non-ASCII passwords", { skip: !has("openssl", ["version"]) && "openssl not installed" }, () => {
  for (const pw of ["short", "pässwörd ✓", "a".repeat(80)]) {
    const want = execFileSync("openssl", ["passwd", "-6", "-salt", "AbC/xyz.0123", pw]).toString().trim();
    assert.equal(sha512Crypt(pw, "AbC/xyz.0123"), want);
  }
});

test("mailbox hashes are in Dovecot's form and verify", () => {
  const h = hashMailboxPassword("correct horse battery");
  assert.match(h, /^\{SHA512-CRYPT\}\$6\$rounds=100000\$[./0-9A-Za-z]{16}\$[./0-9A-Za-z]{86}$/);
  assert.ok(verifySha512Crypt("correct horse battery", h));
  assert.ok(!verifySha512Crypt("wrong", h));
  assert.ok(!verifySha512Crypt("x", "garbage"));
});

test("Dovecot itself accepts our hashes", { skip: !has("doveadm", ["pw", "-l"]) && "doveadm not installed" }, () => {
  const h = hashMailboxPassword("dovecot check ✓");
  const out = execFileSync("doveadm", ["pw", "-t", h, "-p", "dovecot check ✓"]).toString();
  assert.match(out, /verified/);
});
