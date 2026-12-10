import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { randomBytes, scryptSync } from "node:crypto";
import * as openpgp from "openpgp";
import { Db } from "../db/db.service.js";
import { open, seal } from "../crypto/secretbox.js";
import { fields, splitMessage } from "./smime.js";

/**
 * OpenPGP mail (PGP/MIME, RFC 3156), alongside S/MIME. Each mailbox can make a key or bring its own. The private key
 * is stored sealed with a key made from the mailbox password, like the S/MIME key, so it only works while the person
 * is signed in to webmail. Other people's public keys come from the Autocrypt header of mail they send, or are added
 * by hand. Keys are made as Curve25519 (EdDSA/ECDH) OpenPGP v4 keys, which GnuPG, Thunderbird, Proton and others read.
 */

export type PgpInfo = {
  signed: boolean; encrypted: boolean;
  /** The signature checked out against a key SampMail has for the sender. */
  valid?: boolean;
  signer?: string | null;
  fingerprint?: string | null;
  problem?: string;
};

const crlf = (s: string) => s.replace(/\r?\n/g, "\r\n");
const value = (fs: string[], name: string) => fs.find((f) => f.toLowerCase().startsWith(`${name.toLowerCase()}:`))?.slice(name.length + 1).replace(/\r\n[ \t]+/g, " ").trim() ?? "";
const param = (v: string, p: string) => new RegExp(`;\\s*${p}\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`, "i").exec(v)?.slice(1).find((x) => x !== undefined) ?? null;
const bin = (s: string) => Uint8Array.from(Buffer.from(s, "binary"));
const HASH: Record<number, string> = { 2: "pgp-sha1", 8: "pgp-sha256", 9: "pgp-sha384", 10: "pgp-sha512", 11: "pgp-sha224" };

/** Email addresses named in a key's user IDs. */
export function keyAddresses(key: openpgp.Key) {
  return [...new Set(key.getUserIDs().map((u) => (/<([^>\s]+@[^>\s]+)>/.exec(u)?.[1] ?? /^\s*([^\s<>]+@[^\s<>]+)\s*$/.exec(u)?.[1] ?? "").toLowerCase()).filter(Boolean))];
}

/** A key's algorithm in the words other PGP apps use. */
function algorithmName(a: { algorithm: string; bits?: number; curve?: string }) {
  if (/^rsa/i.test(a.algorithm)) return `RSA ${a.bits ?? ""}`.trim();
  if (/ed25519|curve25519|x25519/i.test(`${a.algorithm} ${a.curve ?? ""}`)) return "Curve25519";
  if (/ed448|x448/i.test(a.algorithm)) return "Curve448";
  return a.curve ? `${a.algorithm} (${a.curve})` : a.algorithm;
}

export async function describe(key: openpgp.Key) {
  const exp = await key.getExpirationTime().catch(() => null);
  return {
    fingerprint: key.getFingerprint().toUpperCase(), userIds: key.getUserIDs(), addresses: keyAddresses(key),
    created: key.getCreationTime().toISOString(), expires: exp instanceof Date ? exp.toISOString() : null,
    algorithm: algorithmName(key.getAlgorithmInfo() as { algorithm: string; bits?: number; curve?: string }),
  };
}

/** Makes a new key for an address: Curve25519, no passphrase of its own (it's stored sealed instead). */
export async function generate(name: string, address: string) {
  const { privateKey } = await openpgp.generateKey({ type: "ecc", curve: "curve25519Legacy", userIDs: [{ name: name || undefined, email: address }], format: "object" });
  return privateKey;
}

/** Signs and/or encrypts a built message (RFC 5322, CRLF) as PGP/MIME. Encrypting also signs inside when asked. */
export async function protectPgp(raw: Buffer, o: { sign?: openpgp.PrivateKey; encryptTo?: openpgp.Key[]; autocrypt?: string }) {
  const { head, body } = splitMessage(crlf(raw.toString("binary")));
  const fs = fields(head);
  const isContent = (f: string) => /^content-/i.test(f);
  let entity = `${fs.filter(isContent).join("\r\n")}\r\n\r\n${body}`;
  if (o.encryptTo?.length) {
    const armored = await openpgp.encrypt({ message: await openpgp.createMessage({ binary: bin(entity) }), encryptionKeys: o.encryptTo, signingKeys: o.sign, format: "armored" });
    const b = `----=_SampMail_pgp_${randomBytes(12).toString("hex")}`;
    entity = `Content-Type: multipart/encrypted; protocol="application/pgp-encrypted";\r\n boundary="${b}"\r\n\r\n`
      + `This is an OpenPGP/MIME encrypted message (RFC 4880 and 3156)\r\n--${b}\r\nContent-Type: application/pgp-encrypted\r\nContent-Description: PGP/MIME version identification\r\n\r\nVersion: 1\r\n\r\n`
      + `--${b}\r\nContent-Type: application/octet-stream; name="encrypted.asc"\r\nContent-Description: OpenPGP encrypted message\r\nContent-Disposition: inline; filename="encrypted.asc"\r\n\r\n${crlf(armored as string)}\r\n--${b}--\r\n`;
  } else if (o.sign) {
    const sig = await openpgp.sign({ message: await openpgp.createMessage({ binary: bin(entity) }), signingKeys: o.sign, detached: true, format: "armored" }) as string;
    const algo = (await openpgp.readSignature({ armoredSignature: sig })).packets[0]?.hashAlgorithm;
    const b = `----=_SampMail_pgpsig_${randomBytes(12).toString("hex")}`;
    entity = `Content-Type: multipart/signed; micalg=${HASH[algo ?? 8] ?? "pgp-sha256"}; protocol="application/pgp-signature";\r\n boundary="${b}"\r\n\r\n`
      + `This is an OpenPGP/MIME signed message (RFC 4880 and 3156)\r\n--${b}\r\n${entity}\r\n--${b}\r\n`
      + `Content-Type: application/pgp-signature; name="signature.asc"\r\nContent-Description: OpenPGP digital signature\r\nContent-Disposition: attachment; filename="signature.asc"\r\n\r\n${crlf(sig)}\r\n--${b}--\r\n`;
  }
  const outer = fs.filter((f) => !isContent(f));
  if (o.autocrypt) outer.push(o.autocrypt);
  if (!outer.some((f) => /^mime-version:/i.test(f))) outer.push("MIME-Version: 1.0");
  return Buffer.from(`${outer.join("\r\n")}\r\n${entity}`, "binary");
}

/** The Autocrypt header (autocrypt.org level 1) that hands the public key to the people mail goes to. */
export function autocryptHeader(address: string, publicKey: openpgp.Key) {
  const data = Buffer.from(publicKey.toPublic().write()).toString("base64").match(/.{1,64}/g) ?? [];
  // keydata is folded across lines; readers drop the whitespace.
  return `Autocrypt: addr=${address}; prefer-encrypt=mutual;\r\n keydata=${data.join("\r\n ")}`;
}

/** Reads an Autocrypt header: the sender's public key, if the header is for that sender. */
export async function readAutocrypt(header: string, from: string | null) {
  const v = header.replace(/\r?\n[ \t]+/g, " ");
  const addr = /(?:^|;)\s*addr=([^;\s]+)/i.exec(v)?.[1]?.toLowerCase();
  const data = /(?:^|;)\s*keydata=([A-Za-z0-9+/=\s]+)/i.exec(v)?.[1]?.replace(/\s+/g, "");
  if (!addr || !data || !from || addr !== from.toLowerCase()) return null;
  try {
    const key = await openpgp.readKey({ binaryKey: Uint8Array.from(Buffer.from(data, "base64")) });
    if (key.isPrivate() || !keyAddresses(key).includes(addr)) return null;
    await key.getEncryptionKey();
    return key;
  } catch { return null; }
}

function multipartParts(body: string, boundary: string) {
  const delim = `--${boundary}`;
  const start = body.indexOf(`${delim}\r\n`);
  if (start < 0) return null;
  const p1s = start + delim.length + 2;
  const p1e = body.indexOf(`\r\n${delim}`, p1s);
  if (p1e < 0) return null;
  const p2s = body.indexOf("\r\n", p1e + 2 + delim.length) + 2;
  const p2e = body.indexOf(`\r\n${delim}`, p2s);
  return { first: body.slice(p1s, p1e), second: body.slice(p2s, p2e < 0 ? undefined : p2e) };
}

const fromOf = (raw: string) => {
  const f = value(fields(splitMessage(raw).head), "from");
  return (/<([^>\s]+@[^>\s]+)>/.exec(f)?.[1] ?? /([^\s<>"]+@[^\s<>"]+)/.exec(f)?.[1] ?? null)?.toLowerCase() ?? null;
};

export interface PgpKeys { own: openpgp.PrivateKey | null; peer: (address: string) => Promise<openpgp.Key | null> }

/** Decrypts and checks PGP/MIME mail. Returns the readable message and what was found. */
export async function openPgp(source: Buffer, keys: PgpKeys): Promise<{ source: Buffer; pgp: PgpInfo | null }> {
  let raw = source.toString("binary");
  const from = fromOf(raw);
  const info: PgpInfo = { signed: false, encrypted: false };
  let touched = false;
  const sender = from ? await keys.peer(from) : null;
  const judge = async (sigs: { keyID: openpgp.KeyID; verified: Promise<boolean> }[]) => {
    if (!sigs.length) return;
    info.signed = true;
    const s = sigs[0];
    info.signer = from;
    if (!sender) { info.valid = undefined; info.problem = `Signed, but SampMail doesn't have ${from ?? "the sender"}'s public key yet, so the signature can't be checked.`; return; }
    try { info.valid = await s.verified; info.fingerprint = sender.getFingerprint().toUpperCase(); }
    catch (e) { info.valid = false; info.problem = /could not find signing key/i.test((e as Error).message) ? `Signed with a different key than the one SampMail has for ${from}.` : "The message was changed after it was signed, or the signature is damaged."; }
  };
  for (let layer = 0; layer < 3; layer++) {
    const { head, body } = splitMessage(raw);
    const fs = fields(head);
    const ct = value(fs, "content-type");
    const type = ct.split(";")[0].trim().toLowerCase();
    if (type === "multipart/encrypted" && /pgp-encrypted/i.test(param(ct, "protocol") ?? "")) {
      touched = true; info.encrypted = true;
      if (!keys.own) { info.problem = "This message is encrypted with PGP. Add your PGP key in Mail settings → PGP to read it."; break; }
      const parts = multipartParts(crlf(body), param(ct, "boundary") ?? "");
      const armored = parts ? splitMessage(parts.second).body : "";
      try {
        const message = await openpgp.readMessage({ armoredMessage: armored });
        const out = await openpgp.decrypt({ message, decryptionKeys: keys.own, verificationKeys: sender ?? undefined, format: "binary" });
        await judge(out.signatures);
        raw = `${fs.filter((f) => !/^content-/i.test(f)).join("\r\n")}\r\n${crlf(Buffer.from(out.data as Uint8Array).toString("binary"))}`;
        continue;
      } catch (e) {
        info.problem = /session key|decryption key|no.*key/i.test((e as Error).message) ? "This message is encrypted for a different PGP key than yours." : "This encrypted message couldn't be opened.";
        break;
      }
    }
    if (type === "multipart/signed" && /pgp-signature/i.test(param(ct, "protocol") ?? "")) {
      touched = true; info.signed = true;
      const parts = multipartParts(crlf(body), param(ct, "boundary") ?? "");
      if (!parts) { info.valid = false; info.problem = "The signed message is damaged."; break; }
      try {
        const signature = await openpgp.readSignature({ armoredSignature: splitMessage(parts.second).body });
        if (sender) {
          const v = await openpgp.verify({ message: await openpgp.createMessage({ binary: bin(parts.first) }), signature, verificationKeys: sender });
          await judge(v.signatures);
        } else await judge([{ keyID: signature.getSigningKeyIDs()[0], verified: Promise.resolve(false) }]);
      } catch { info.valid = false; info.problem = "The signature is damaged."; }
      raw = `${fs.filter((f) => !/^content-/i.test(f)).join("\r\n")}\r\n${parts.first}`;
      continue;
    }
    break;
  }
  return { source: touched ? Buffer.from(raw, "binary") : source, pgp: touched ? info : null };
}

type Ctx = { mailboxId: string; address: string; name?: string; password: string };

@Injectable()
export class PgpService {
  constructor(private db: Db) {}

  private wrapKey(password: string, salt: Buffer) { return scryptSync(password, salt, 32, { N: 16384, r: 8, p: 1 }); }

  async status(mailboxId: string) {
    const r = await this.db.one("SELECT public_armored, sign_default, encrypt_default, autocrypt FROM mailbox_pgp WHERE mailbox_id = $1", [mailboxId]);
    const people = (await this.db.query("SELECT address::text, fingerprint, source, seen_at FROM pgp_peer_keys WHERE mailbox_id = $1 ORDER BY address", [mailboxId])).rows
      .map((p) => ({ address: p.address, fingerprint: p.fingerprint, source: p.source, seenAt: new Date(p.seen_at).toISOString() }));
    if (!r) return { key: null, signByDefault: false, encryptByDefault: false, autocrypt: true, people };
    return { key: await describe(await openpgp.readKey({ armoredKey: r.public_armored })), signByDefault: r.sign_default, encryptByDefault: r.encrypt_default, autocrypt: r.autocrypt, people };
  }

  private async store(ctx: Ctx, key: openpgp.PrivateKey) {
    const salt = randomBytes(16);
    const keyEnc = seal(this.wrapKey(ctx.password, salt), key.armor(), `pgp:${ctx.mailboxId}`);
    await this.db.query(
      `INSERT INTO mailbox_pgp (mailbox_id, public_armored, fingerprint, key_enc, key_salt) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (mailbox_id) DO UPDATE SET public_armored = EXCLUDED.public_armored, fingerprint = EXCLUDED.fingerprint, key_enc = EXCLUDED.key_enc, key_salt = EXCLUDED.key_salt, created_at = now()`,
      [ctx.mailboxId, key.toPublic().armor(), key.getFingerprint().toUpperCase(), keyEnc, salt.toString("base64")]);
    return this.status(ctx.mailboxId);
  }

  async generate(ctx: Ctx) { return this.store(ctx, await generate(ctx.name ?? "", ctx.address)); }

  /** Brings an existing private key (armored), unlocking it with its own passphrase. */
  async import(ctx: Ctx, armored: string, passphrase: string) {
    let key: openpgp.PrivateKey;
    try { key = await openpgp.readPrivateKey({ armoredKey: armored }); }
    catch { throw new BadRequestException({ error: "pgp_unreadable", fields: [{ field: "key", problem: "That isn't an OpenPGP private key. Export it with “gpg --armor --export-secret-keys you@example.com”." }] }); }
    if (!keyAddresses(key).includes(ctx.address.toLowerCase())) throw new BadRequestException({ error: "pgp_wrong_address", fields: [{ field: "key", problem: `That key isn't for ${ctx.address}. Its addresses: ${keyAddresses(key).join(", ") || "none"}.` }] });
    if (!key.isDecrypted()) {
      try { key = await openpgp.decryptKey({ privateKey: key, passphrase }); }
      catch { throw new BadRequestException({ error: "pgp_passphrase", fields: [{ field: "passphrase", problem: "That passphrase doesn't unlock the key." }] }); }
    }
    try { await key.getSigningKey(); await key.getEncryptionKey(); }
    catch { throw new BadRequestException({ error: "pgp_unusable", fields: [{ field: "key", problem: "That key can't both sign and encrypt (it may have expired or been revoked)." }] }); }
    return this.store(ctx, key);
  }

  async remove(mailboxId: string) {
    await this.db.query("DELETE FROM mailbox_pgp WHERE mailbox_id = $1", [mailboxId]);
    return this.status(mailboxId);
  }

  async prefs(mailboxId: string, p: { signByDefault: boolean; encryptByDefault: boolean; autocrypt: boolean }) {
    const r = await this.db.query("UPDATE mailbox_pgp SET sign_default = $2, encrypt_default = $3, autocrypt = $4 WHERE mailbox_id = $1", [mailboxId, p.signByDefault, p.encryptByDefault, p.autocrypt]);
    if (!r.rowCount) throw new NotFoundException({ error: "no_key", message: "Make or add your PGP key first." });
    return this.status(mailboxId);
  }

  async publicKey(mailboxId: string) {
    const r = await this.db.one("SELECT public_armored FROM mailbox_pgp WHERE mailbox_id = $1", [mailboxId]);
    if (!r) throw new NotFoundException({ error: "no_key", message: "Make or add your PGP key first." });
    return r.public_armored as string;
  }

  /** The person's private key, unlocked with their mailbox password. Null when they have none. */
  async own(ctx: { mailboxId: string; password: string }): Promise<openpgp.PrivateKey | null> {
    const r = await this.db.one("SELECT key_enc, key_salt FROM mailbox_pgp WHERE mailbox_id = $1", [ctx.mailboxId]);
    if (!r) return null;
    let armored: string;
    try { armored = open(this.wrapKey(ctx.password, Buffer.from(r.key_salt, "base64")), r.key_enc, `pgp:${ctx.mailboxId}`); }
    catch { throw new BadRequestException({ error: "pgp_locked", message: "Your PGP key was added before the mailbox password changed, so it can't be unlocked. Add it again in Mail settings → PGP." }); }
    return openpgp.readPrivateKey({ armoredKey: armored });
  }

  async peers(mailboxId: string, addresses: string[]) {
    const rows = (await this.db.query("SELECT address::text, public_armored FROM pgp_peer_keys WHERE mailbox_id = $1 AND address = ANY($2::citext[])", [mailboxId, addresses])).rows;
    const out = new Map<string, openpgp.Key>();
    for (const r of rows) { try { const k = await openpgp.readKey({ armoredKey: r.public_armored }); await k.getEncryptionKey(); out.set(r.address.toLowerCase(), k); } catch { /* expired or revoked: can't encrypt to it */ } }
    return out;
  }

  /** Adds other people's public keys by hand (a pasted block may hold several). */
  async addPeople(mailboxId: string, armored: string) {
    let keys: openpgp.Key[];
    try { keys = await openpgp.readKeys({ armoredKeys: armored }); }
    catch { throw new BadRequestException({ error: "pgp_unreadable", fields: [{ field: "key", problem: "That isn't an OpenPGP public key block (it starts with -----BEGIN PGP PUBLIC KEY BLOCK-----)." }] }); }
    const added: string[] = [];
    for (const k of keys) {
      const pub = k.toPublic();
      for (const a of keyAddresses(pub)) {
        await this.db.query(
          `INSERT INTO pgp_peer_keys (mailbox_id, address, public_armored, fingerprint, source) VALUES ($1, $2, $3, $4, 'manual')
           ON CONFLICT (mailbox_id, address) DO UPDATE SET public_armored = EXCLUDED.public_armored, fingerprint = EXCLUDED.fingerprint, source = 'manual', seen_at = now()`,
          [mailboxId, a, pub.armor(), pub.getFingerprint().toUpperCase()]);
        added.push(a);
      }
    }
    if (!added.length) throw new BadRequestException({ error: "pgp_no_address", fields: [{ field: "key", problem: "That key doesn't name any email address." }] });
    return { added, ...(await this.status(mailboxId)) };
  }

  async removePerson(mailboxId: string, address: string) {
    await this.db.query("DELETE FROM pgp_peer_keys WHERE mailbox_id = $1 AND address = $2", [mailboxId, address]);
    return this.status(mailboxId);
  }

  /** Signs and/or encrypts an outgoing message; adds the Autocrypt header when the person has a key and allows it. */
  async protectOutgoing(ctx: Ctx, raw: Buffer, recipients: string[], o: { sign?: boolean; encrypt?: boolean }) {
    const row = await this.db.one("SELECT public_armored, autocrypt FROM mailbox_pgp WHERE mailbox_id = $1", [ctx.mailboxId]);
    if (!o.sign && !o.encrypt) {
      if (!row?.autocrypt) return raw;
      return protectPgp(raw, { autocrypt: autocryptHeader(ctx.address, await openpgp.readKey({ armoredKey: row.public_armored })) });
    }
    const own = await this.own(ctx);
    if (!own) throw new BadRequestException({ error: "no_pgp_key", message: "Make or add your PGP key in Mail settings → PGP to sign or encrypt with PGP." });
    let encryptTo: openpgp.Key[] | undefined;
    if (o.encrypt) {
      const known = await this.peers(ctx.mailboxId, recipients);
      const missing = [...new Set(recipients.map((r) => r.toLowerCase()))].filter((r) => r !== ctx.address.toLowerCase() && !known.has(r));
      if (missing.length) throw new BadRequestException({ error: "pgp_no_recipient_key", message: `Can't encrypt with PGP: SampMail doesn't have a public key for ${missing.join(", ")}. Add their key in Mail settings → PGP, or send without encryption.` });
      encryptTo = [own.toPublic(), ...known.values()]; // the sender too, so the copy in Sent can be read
    }
    return protectPgp(raw, { sign: o.sign || o.encrypt ? own : undefined, encryptTo, autocrypt: row?.autocrypt ? autocryptHeader(ctx.address, own) : undefined });
  }

  /** Opens a stored message: decrypts and checks PGP/MIME, and learns the sender's key from an Autocrypt header. */
  async openIncoming(ctx: { mailboxId: string; password: string }, source: Buffer) {
    const raw = source.toString("binary");
    const fs = fields(splitMessage(raw).head);
    const from = fromOf(raw);
    const ac = value(fs, "autocrypt");
    if (ac && from) {
      const key = await readAutocrypt(ac, from);
      // Hand-added keys win over Autocrypt; otherwise the newest key seen replaces the old one.
      if (key) await this.db.query(
        `INSERT INTO pgp_peer_keys (mailbox_id, address, public_armored, fingerprint, source) VALUES ($1, $2, $3, $4, 'autocrypt')
         ON CONFLICT (mailbox_id, address) DO UPDATE SET public_armored = EXCLUDED.public_armored, fingerprint = EXCLUDED.fingerprint, seen_at = now()
         WHERE pgp_peer_keys.source = 'autocrypt'`, [ctx.mailboxId, from, key.armor(), key.getFingerprint().toUpperCase()]);
    }
    const type = value(fs, "content-type").split(";")[0].trim().toLowerCase();
    if (type !== "multipart/encrypted" && type !== "multipart/signed") return { source, pgp: null };
    const own = type === "multipart/encrypted" ? await this.own(ctx).catch(() => null) : null;
    return openPgp(source, { own, peer: async (a) => (await this.peerAny(ctx.mailboxId, a)) });
  }

  /** A sender's key for checking signatures (even one that can no longer encrypt). */
  private async peerAny(mailboxId: string, address: string) {
    const r = await this.db.one("SELECT public_armored FROM pgp_peer_keys WHERE mailbox_id = $1 AND address = $2", [mailboxId, address]);
    return r ? openpgp.readKey({ armoredKey: r.public_armored }).catch(() => null) : null;
  }
}
