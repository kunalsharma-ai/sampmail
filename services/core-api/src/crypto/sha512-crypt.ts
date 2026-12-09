import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * SHA512-CRYPT ($6$, Ulrich Drepper's specification), the password format Dovecot and Postfix verify with crypt(3).
 * Mailbox passwords use it because the mail servers, not this API, check them at IMAP/SMTP sign-in.
 * Checked against the published vectors, `openssl passwd -6` and `doveadm pw` in the unit tests.
 */
const ITOA64 = "./0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const ORDER = [[0, 21, 42], [22, 43, 1], [44, 2, 23], [3, 24, 45], [25, 46, 4], [47, 5, 26], [6, 27, 48], [28, 49, 7], [50, 8, 29], [9, 30, 51], [31, 52, 10],
  [53, 11, 32], [12, 33, 54], [34, 55, 13], [56, 14, 35], [15, 36, 57], [37, 58, 16], [59, 17, 38], [18, 39, 60], [40, 61, 19], [62, 20, 41]];
export const DEFAULT_ROUNDS = 5000;
export const MAILBOX_ROUNDS = 100_000;

const sha = (...parts: Buffer[]) => { const h = createHash("sha512"); for (const p of parts) h.update(p); return h.digest(); };
const repeat = (src: Buffer, len: number) => { const out = Buffer.alloc(len); for (let i = 0; i < len; i++) out[i] = src[i % src.length]; return out; };

function b64(b2: number, b1: number, b0: number, n: number) {
  let w = (b2 << 16) | (b1 << 8) | b0, s = "";
  while (n-- > 0) { s += ITOA64[w & 0x3f]; w >>>= 6; }
  return s;
}

/** `rounds` given explicitly (even 5000) is written into the hash, as glibc does. */
export function sha512Crypt(password: string, salt: string, rounds?: number): string {
  const P = Buffer.from(password, "utf8");
  const S = Buffer.from(salt, "utf8").subarray(0, 16);
  const R = rounds === undefined ? DEFAULT_ROUNDS : Math.min(999_999_999, Math.max(1000, Math.floor(rounds)));

  const B = sha(P, S, P);
  const a = createHash("sha512").update(P).update(S);
  a.update(repeat(B, P.length));
  for (let i = P.length; i > 0; i >>= 1) a.update(i & 1 ? B : P);
  let C = a.digest();

  const DP = createHash("sha512"); for (let i = 0; i < P.length; i++) DP.update(P);
  const Pseq = repeat(DP.digest(), P.length);
  const DS = createHash("sha512"); for (let i = 0; i < 16 + C[0]; i++) DS.update(S);
  const Sseq = repeat(DS.digest(), S.length);

  for (let r = 0; r < R; r++) {
    const h = createHash("sha512");
    h.update(r & 1 ? Pseq : C);
    if (r % 3) h.update(Sseq);
    if (r % 7) h.update(Pseq);
    h.update(r & 1 ? C : Pseq);
    C = h.digest();
  }

  let out = "";
  for (const [x, y, z] of ORDER) out += b64(C[x], C[y], C[z], 4);
  out += b64(0, 0, C[63], 2);
  return `$6$${rounds === undefined ? "" : `rounds=${R}$`}${S.toString("utf8")}$${out}`;
}

export function newSalt(): string {
  let s = "";
  for (const b of randomBytes(16)) s += ITOA64[b & 0x3f];
  return s;
}

/** Hash for a mailbox password, in Dovecot's {SCHEME} form. */
export function hashMailboxPassword(password: string): string {
  return `{SHA512-CRYPT}${sha512Crypt(password, newSalt(), MAILBOX_ROUNDS)}`;
}

export function verifySha512Crypt(password: string, stored: string): boolean {
  const s = stored.replace(/^\{SHA512-CRYPT\}/, "");
  const m = /^\$6\$(?:rounds=(\d+)\$)?([^$]{0,16})\$([./0-9A-Za-z]{86})$/.exec(s);
  if (!m) return false;
  const again = sha512Crypt(password, m[2], m[1] ? Number(m[1]) : undefined);
  const x = Buffer.from(again), y = Buffer.from(s);
  return x.length === y.length && timingSafeEqual(x, y);
}
