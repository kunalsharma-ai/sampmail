import { randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number, opts: object) => Promise<Buffer>;

// scrypt parameters (N=2^15, r=8, p=1) follow the OWASP Password Storage Cheat Sheet.
const N = 32768, r = 8, p = 1, KEYLEN = 32;
const maxmem = 64 * 1024 * 1024;

/** Hash format: scrypt$N$r$p$salt$hash (base64). Parameters are stored so they can be raised later. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scrypt(password.normalize("NFKC"), salt, KEYLEN, { N, r, p, maxmem });
  return ["scrypt", N, r, p, salt.toString("base64"), hash.toString("base64")].join("$");
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [alg, n, rr, pp, salt, hash] = stored.split("$");
  if (alg !== "scrypt" || !salt || !hash) return false;
  const expected = Buffer.from(hash, "base64");
  const got = await scrypt(password.normalize("NFKC"), Buffer.from(salt, "base64"), expected.length, { N: +n, r: +rr, p: +pp, maxmem });
  return timingSafeEqual(expected, got);
}

/** Minimum policy: 10+ characters, not all one character class of digits only. Long passphrases are fine. */
export function passwordProblem(pw: string): string | null {
  if (pw.length < 10) return "Use at least 10 characters.";
  if (pw.length > 200) return "Use at most 200 characters.";
  if (/^\d+$/.test(pw)) return "Don't use only numbers.";
  if (/^(.)\1+$/.test(pw)) return "Don't repeat one character.";
  return null;
}
