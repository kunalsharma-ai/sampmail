import { createHash, randomBytes } from "node:crypto";

/** 256-bit random token for sessions; only the SHA-256 hash is stored. */
export function newToken(prefix: string): string {
  return `${prefix}_${randomBytes(32).toString("base64url")}`;
}

export function sha256(s: string): Buffer {
  return createHash("sha256").update(s).digest();
}
