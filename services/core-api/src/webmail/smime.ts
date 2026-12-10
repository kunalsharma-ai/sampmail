import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { createHash, randomBytes, scryptSync, verify as cryptoVerify, X509Certificate } from "node:crypto";
import { rootCertificates } from "node:tls";
import forge from "node-forge";
import { Db } from "../db/db.service.js";
import { open, seal } from "../crypto/secretbox.js";

/**
 * S/MIME (RFC 8551): signing and encrypting mail with the person's own certificate, and checking and opening S/MIME
 * mail they receive. The private key is stored encrypted with a key made from the mailbox password, so it can only be
 * used while the person is signed in to webmail (not by background jobs, and not by someone with only the database
 * and the server key). Changing the mailbox password means uploading the certificate again.
 */

const O = forge.pki.oids;
const HASHES: Record<string, string> = { [O.sha1]: "sha1", [O.sha256]: "sha256", [O.sha384]: "sha384", [O.sha512]: "sha512" };
const MESSAGE_DIGEST = "1.2.840.113549.1.9.4";
const RSA_PSS = "1.2.840.113549.1.1.10";

export type SmimeInfo = {
  signed: boolean; encrypted: boolean;
  /** Signature checked and the content unchanged. */
  valid?: boolean;
  /** The signer's certificate leads to a certificate authority this server trusts. */
  trusted?: boolean;
  signer?: string | null;
  problem?: string;
};

// ---- MIME helpers (bytes kept as "binary" strings so signatures cover exactly what was sent) ----

export function splitMessage(raw: string) {
  const i = raw.indexOf("\r\n\r\n");
  const j = raw.indexOf("\n\n");
  if (i < 0 && j < 0) return { head: raw, body: "", nl: "\r\n" };
  if (i >= 0 && (j < 0 || i < j)) return { head: raw.slice(0, i), body: raw.slice(i + 4), nl: "\r\n" };
  return { head: raw.slice(0, j), body: raw.slice(j + 2), nl: "\n" };
}
export function fields(head: string) {
  const out: string[] = [];
  for (const line of head.split(/\r?\n/)) {
    if (/^[ \t]/.test(line) && out.length) out[out.length - 1] += `\r\n${line}`;
    else if (line) out.push(line);
  }
  return out;
}
const value = (fs: string[], name: string) => fs.find((f) => f.toLowerCase().startsWith(`${name.toLowerCase()}:`))?.slice(name.length + 1).replace(/\r\n[ \t]+/g, " ").trim() ?? "";
const param = (v: string, p: string) => new RegExp(`;\\s*${p}\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`, "i").exec(v)?.slice(1).find((x) => x !== undefined) ?? null;
const wrap64 = (bin: string) => (forge.util.encode64(bin).match(/.{1,76}/g) ?? []).join("\r\n");
const crlf = (s: string) => s.replace(/\r?\n/g, "\r\n");

// ---- Certificates ----

const pemOf = (der: Buffer) => `-----BEGIN CERTIFICATE-----\n${(der.toString("base64").match(/.{1,64}/g) ?? []).join("\n")}\n-----END CERTIFICATE-----\n`;
const roots = (() => { let r: X509Certificate[] | null = null; return () => (r ??= rootCertificates.map((p) => { try { return new X509Certificate(p); } catch { return null; } }).filter((x): x is X509Certificate => !!x)); })();

/** Whether the certificate chains to a root this server trusts, using the extra certificates sent with it. */
export function chainsToRoot(leaf: X509Certificate, extra: X509Certificate[], at = new Date(), extraRoots: X509Certificate[] = []) {
  const all = [...roots(), ...extraRoots];
  let cur = leaf;
  for (let depth = 0; depth < 8; depth++) {
    if (new Date(cur.validFrom) > at || new Date(cur.validTo) < at) return false;
    const root = all.find((r) => cur.checkIssued(r) && cur.verify(r.publicKey));
    if (root) return true;
    const next = extra.find((c) => c !== cur && c.fingerprint256 !== cur.fingerprint256 && cur.checkIssued(c) && cur.verify(c.publicKey));
    if (!next) return false;
    cur = next;
  }
  return false;
}

export function certEmail(x: X509Certificate, address: string) {
  return !!x.checkEmail(address, { subject: "always" });
}

export function parseP12(b64: string, passphrase: string) {
  let p12: forge.pkcs12.Pkcs12Pfx;
  try { p12 = forge.pkcs12.pkcs12FromAsn1(forge.asn1.fromDer(forge.util.decode64(b64)), false, passphrase); }
  catch (e) {
    const m = (e as Error).message ?? "";
    if (/OID is not RSA|not RSA/i.test(m)) throw new BadRequestException({ error: "smime_unsupported", fields: [{ field: "file", problem: "Only RSA certificates are supported for now." }] });
    throw new BadRequestException({ error: "smime_p12", fields: [{ field: "passphrase", problem: "Couldn't open that file. Check the file's password (it's the one you set when you exported the certificate)." }] });
  }
  const bags = (t: string) => p12.getBags({ bagType: t })[t] ?? [];
  const key = [...bags(O.pkcs8ShroudedKeyBag), ...bags(O.keyBag)].map((b) => b.key).find(Boolean) as forge.pki.rsa.PrivateKey | undefined;
  const certs = bags(O.certBag).map((b) => b.cert).filter(Boolean) as forge.pki.Certificate[];
  if (!key) throw new BadRequestException({ error: "smime_no_key", fields: [{ field: "file", problem: "That file has no private key. Export the certificate together with its private key (.p12 or .pfx)." }] });
  const leaf = certs.find((c) => (c.publicKey as forge.pki.rsa.PublicKey).n?.equals(key.n));
  if (!leaf) throw new BadRequestException({ error: "smime_no_cert", fields: [{ field: "file", problem: "That file's certificate doesn't belong to its private key." }] });
  return { key, leaf, chain: certs.filter((c) => c !== leaf) };
}

// ---- Signing and encrypting ----

export function signDetached(entity: string, key: forge.pki.rsa.PrivateKey, cert: forge.pki.Certificate, chain: forge.pki.Certificate[]) {
  const p7 = forge.pkcs7.createSignedData();
  p7.content = forge.util.createBuffer(entity);
  p7.addCertificate(cert);
  for (const c of chain) p7.addCertificate(c);
  p7.addSigner({
    key, certificate: cert, digestAlgorithm: O.sha256,
    authenticatedAttributes: [{ type: O.contentType, value: O.data }, { type: O.messageDigest }, { type: O.signingTime, value: new Date() as unknown as string }],
  });
  p7.sign({ detached: true });
  return forge.asn1.toDer(p7.toAsn1()).getBytes();
}

export function envelope(entity: string, recipients: forge.pki.Certificate[]) {
  const p7 = forge.pkcs7.createEnvelopedData();
  for (const r of recipients) p7.addRecipient(r);
  p7.content = forge.util.createBuffer(entity);
  p7.encrypt(undefined, O["aes256-CBC"]);
  return forge.asn1.toDer(p7.toAsn1()).getBytes();
}

/** Wraps a built message (RFC 5322, CRLF) as S/MIME: signed (multipart/signed), then encrypted if asked. */
export function protect(raw: Buffer, o: { sign?: { key: forge.pki.rsa.PrivateKey; cert: forge.pki.Certificate; chain: forge.pki.Certificate[] }; encryptTo?: forge.pki.Certificate[] }) {
  const { head, body } = splitMessage(crlf(raw.toString("binary")));
  const fs = fields(head);
  const isContent = (f: string) => /^content-/i.test(f);
  let entity = `${fs.filter(isContent).join("\r\n")}\r\n\r\n${body}`;
  if (o.sign) {
    const sig = signDetached(entity, o.sign.key, o.sign.cert, o.sign.chain);
    const b = `----=_SampMail_signed_${randomBytes(12).toString("hex")}`;
    entity = `Content-Type: multipart/signed; protocol="application/pkcs7-signature"; micalg=sha-256;\r\n boundary="${b}"\r\n\r\n`
      + `This is a cryptographically signed message in MIME format.\r\n\r\n--${b}\r\n${entity}\r\n--${b}\r\n`
      + `Content-Type: application/pkcs7-signature; name="smime.p7s"\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: attachment; filename="smime.p7s"\r\nContent-Description: S/MIME Cryptographic Signature\r\n\r\n${wrap64(sig)}\r\n--${b}--\r\n`;
  }
  if (o.encryptTo?.length) {
    entity = `Content-Type: application/pkcs7-mime; smime-type=enveloped-data; name="smime.p7m"\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: attachment; filename="smime.p7m"\r\nContent-Description: S/MIME Encrypted Message\r\n\r\n${wrap64(envelope(entity, o.encryptTo))}\r\n`;
  }
  const outer = fs.filter((f) => !isContent(f));
  if (!outer.some((f) => /^mime-version:/i.test(f))) outer.push("MIME-Version: 1.0");
  return Buffer.from(`${outer.join("\r\n")}\r\n${entity}`, "binary");
}

// ---- Checking signatures ----

/** Checks a detached CMS signature over content. Returns the signer's certificate (and the others sent) when valid. */
export function verifyDetached(content: string, sigDer: string): { valid: boolean; signer: X509Certificate | null; certs: X509Certificate[]; problem?: string } {
  let ci: forge.asn1.Asn1;
  try { ci = forge.asn1.fromDer(sigDer); } catch { return { valid: false, signer: null, certs: [], problem: "The signature is damaged." }; }
  const sd = ((ci.value as forge.asn1.Asn1[])[1]?.value as forge.asn1.Asn1[] | undefined)?.[0];
  const parts = (sd?.value ?? []) as forge.asn1.Asn1[];
  const certNode = parts.find((p) => p.tagClass === forge.asn1.Class.CONTEXT_SPECIFIC && p.type === 0);
  const certs = ((certNode?.value ?? []) as forge.asn1.Asn1[]).map((c) => { try { return new X509Certificate(Buffer.from(forge.asn1.toDer(c).getBytes(), "binary")); } catch { return null; } }).filter((x): x is X509Certificate => !!x);
  const signerSet = [...parts].reverse().find((p) => p.tagClass === forge.asn1.Class.UNIVERSAL && p.type === forge.asn1.Type.SET);
  const si = ((signerSet?.value ?? []) as forge.asn1.Asn1[])[0];
  if (!si) return { valid: false, signer: null, certs, problem: "The signature has no signer." };
  const f = si.value as forge.asn1.Asn1[];
  const digestOid = forge.asn1.derToOid((f[2].value as forge.asn1.Asn1[])[0].value as string);
  const hash = HASHES[digestOid];
  if (!hash) return { valid: false, signer: null, certs, problem: "The signature uses a digest SampMail doesn't support." };
  let k = 3;
  const attrs = f[k]?.tagClass === forge.asn1.Class.CONTEXT_SPECIFIC && f[k]?.type === 0 ? f[k++] : null;
  const sigAlg = forge.asn1.derToOid((f[k++].value as forge.asn1.Asn1[])[0].value as string);
  const signature = Buffer.from(f[k].value as string, "binary");
  if (sigAlg === RSA_PSS) return { valid: false, signer: null, certs, problem: "RSA-PSS signatures aren't supported yet." };
  const digest = createHash(hash).update(Buffer.from(content, "binary")).digest();
  let signed: Buffer;
  if (attrs) {
    const md = (attrs.value as forge.asn1.Asn1[]).find((a) => forge.asn1.derToOid((a.value as forge.asn1.Asn1[])[0].value as string) === MESSAGE_DIGEST);
    const given = md ? Buffer.from(((md.value as forge.asn1.Asn1[])[1].value as forge.asn1.Asn1[])[0].value as string, "binary") : null;
    if (!given || !given.equals(digest)) return { valid: false, signer: null, certs, problem: "The message was changed after it was signed." };
    const der = Buffer.from(forge.asn1.toDer(attrs).getBytes(), "binary");
    der[0] = 0x31; // signed over as a SET OF, not the [0] tag it's stored with
    signed = der;
  } else signed = Buffer.from(content, "binary");
  for (const c of certs) {
    try { if (cryptoVerify(hash, signed, c.publicKey, signature)) return { valid: true, signer: c, certs }; } catch { /* key type mismatch: try the next */ }
  }
  return { valid: false, signer: null, certs, problem: "The signature doesn't match the certificate sent with it." };
}

/** The exact bytes of the first part of a multipart body and the second part, as sent. */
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

// ---- Storage ----

export interface OwnCert { key: forge.pki.rsa.PrivateKey; cert: forge.pki.Certificate; chain: forge.pki.Certificate[] }

@Injectable()
export class SmimeService {
  constructor(private db: Db) {}

  private wrapKey(password: string, salt: Buffer) { return scryptSync(password, salt, 32, { N: 16384, r: 8, p: 1 }); }

  async status(mailboxId: string) {
    const r = await this.db.one("SELECT cert_pem, sign_default, encrypt_default, created_at FROM mailbox_smime WHERE mailbox_id = $1", [mailboxId]);
    const peers = Number((await this.db.one("SELECT count(*) FROM smime_peer_certs WHERE mailbox_id = $1", [mailboxId]))?.count ?? 0);
    if (!r) return { certificate: null, signByDefault: false, encryptByDefault: false, knownPeople: peers };
    const x = new X509Certificate(r.cert_pem);
    return { certificate: { subject: x.subject.replace(/\n/g, ", "), issuer: x.issuer.replace(/\n/g, ", "), validFrom: new Date(x.validFrom).toISOString(), validTo: new Date(x.validTo).toISOString(), fingerprint: x.fingerprint256, trusted: chainsToRoot(x, []) }, signByDefault: r.sign_default, encryptByDefault: r.encrypt_default, knownPeople: peers };
  }

  async install(ctx: { mailboxId: string; address: string; password: string }, b64: string, passphrase: string) {
    const { key, leaf, chain } = parseP12(b64, passphrase);
    const x = new X509Certificate(forge.pki.certificateToPem(leaf));
    if (!certEmail(x, ctx.address)) throw new BadRequestException({ error: "smime_wrong_address", fields: [{ field: "file", problem: `That certificate is for a different email address, not ${ctx.address}.` }] });
    if (new Date(x.validTo) < new Date()) throw new BadRequestException({ error: "smime_expired", fields: [{ field: "file", problem: `That certificate expired on ${new Date(x.validTo).toDateString()}.` }] });
    const salt = randomBytes(16);
    const keyEnc = seal(this.wrapKey(ctx.password, salt), forge.pki.privateKeyToPem(key), `smime:${ctx.mailboxId}`);
    await this.db.query(
      `INSERT INTO mailbox_smime (mailbox_id, cert_pem, chain_pem, key_enc, key_salt, sign_default) VALUES ($1, $2, $3, $4, $5, true)
       ON CONFLICT (mailbox_id) DO UPDATE SET cert_pem = EXCLUDED.cert_pem, chain_pem = EXCLUDED.chain_pem, key_enc = EXCLUDED.key_enc, key_salt = EXCLUDED.key_salt, created_at = now()`,
      [ctx.mailboxId, x.toString(), chain.map((c) => forge.pki.certificateToPem(c)).join(""), keyEnc, salt.toString("base64")]);
    return this.status(ctx.mailboxId);
  }

  async remove(mailboxId: string) {
    await this.db.query("DELETE FROM mailbox_smime WHERE mailbox_id = $1", [mailboxId]);
    return this.status(mailboxId);
  }

  async prefs(mailboxId: string, p: { signByDefault: boolean; encryptByDefault: boolean }) {
    const r = await this.db.query("UPDATE mailbox_smime SET sign_default = $2, encrypt_default = $3 WHERE mailbox_id = $1", [mailboxId, p.signByDefault, p.encryptByDefault]);
    if (!r.rowCount) throw new NotFoundException({ error: "no_certificate", message: "Add your certificate first." });
    return this.status(mailboxId);
  }

  /** The person's certificate and key, unlocked with their mailbox password. Null when they have none. */
  async own(ctx: { mailboxId: string; password: string }): Promise<OwnCert | null> {
    const r = await this.db.one("SELECT cert_pem, chain_pem, key_enc, key_salt FROM mailbox_smime WHERE mailbox_id = $1", [ctx.mailboxId]);
    if (!r) return null;
    let pem: string;
    try { pem = open(this.wrapKey(ctx.password, Buffer.from(r.key_salt, "base64")), r.key_enc, `smime:${ctx.mailboxId}`); }
    catch { throw new BadRequestException({ error: "smime_locked", message: "Your certificate was added before the mailbox password changed, so it can't be unlocked. Add it again in Mail settings → Security." }); }
    const chain = (r.chain_pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? []).map((p: string) => forge.pki.certificateFromPem(p));
    return { key: forge.pki.privateKeyFromPem(pem) as forge.pki.rsa.PrivateKey, cert: forge.pki.certificateFromPem(r.cert_pem), chain };
  }

  /** Certificates of people who sent this mailbox signed mail, by address. */
  async peers(mailboxId: string, addresses: string[]) {
    const rows = (await this.db.query("SELECT address::text, cert_pem FROM smime_peer_certs WHERE mailbox_id = $1 AND address = ANY($2::citext[]) AND not_after > now()", [mailboxId, addresses])).rows;
    return new Map(rows.map((r) => [r.address.toLowerCase(), r.cert_pem as string]));
  }

  /** Signs and/or encrypts a message being sent. Encrypting needs a certificate for every recipient. */
  async protectOutgoing(ctx: { mailboxId: string; address: string; password: string }, raw: Buffer, recipients: string[], o: { sign?: boolean; encrypt?: boolean }) {
    if (!o.sign && !o.encrypt) return raw;
    const own = await this.own(ctx);
    if (!own) throw new BadRequestException({ error: "no_certificate", message: "Add your S/MIME certificate in Mail settings → Security to sign or encrypt mail." });
    let encryptTo: forge.pki.Certificate[] | undefined;
    if (o.encrypt) {
      const known = await this.peers(ctx.mailboxId, recipients);
      const missing = [...new Set(recipients.map((r) => r.toLowerCase()))].filter((r) => r !== ctx.address.toLowerCase() && !known.has(r));
      if (missing.length) throw new BadRequestException({ error: "smime_no_recipient_cert", message: `Can't encrypt: SampMail doesn't have a certificate for ${missing.join(", ")}. Ask them to send you a signed message first, or send without encryption.` });
      // The sender is a recipient too, so the copy in Sent can be read.
      encryptTo = [own.cert, ...[...known.values()].map((p) => forge.pki.certificateFromPem(p))];
    }
    return protect(raw, { sign: o.sign ? own : undefined, encryptTo });
  }

  /**
   * Opens a stored message for reading: decrypts it if it's encrypted to this mailbox, checks its signature if signed,
   * and remembers the certificates of people whose signatures check out (so mail to them can be encrypted).
   */
  async openIncoming(ctx: { mailboxId: string; password: string }, source: Buffer, from?: string | null): Promise<{ source: Buffer; smime: SmimeInfo | null }> {
    let raw = source.toString("binary");
    if (from === undefined) {
      const f = value(fields(splitMessage(raw).head), "from");
      from = (/<([^>\s]+@[^>\s]+)>/.exec(f)?.[1] ?? /([^\s<>"]+@[^\s<>"]+)/.exec(f)?.[1] ?? null);
    }
    const info: SmimeInfo = { signed: false, encrypted: false };
    let touched = false;
    for (let layer = 0; layer < 3; layer++) {
      const { head, body } = splitMessage(raw);
      const fs = fields(head);
      const ct = value(fs, "content-type");
      const type = ct.split(";")[0].trim().toLowerCase();
      if ((type === "application/pkcs7-mime" || type === "application/x-pkcs7-mime") && (param(ct, "smime-type") ?? "enveloped-data").toLowerCase() === "enveloped-data") {
        touched = true; info.encrypted = true;
        const own = await this.own(ctx).catch(() => null);
        if (!own) { info.problem = "This message is encrypted. Add your S/MIME certificate in Mail settings → Security to read it."; break; }
        try {
          const p7 = forge.pkcs7.messageFromAsn1(forge.asn1.fromDer(forge.util.decode64(body.replace(/\s+/g, "")))) as forge.pkcs7.PkcsEnvelopedData & { findRecipient: (c: forge.pki.Certificate) => unknown; decrypt: (r: unknown, k: forge.pki.rsa.PrivateKey) => void; content: forge.util.ByteStringBuffer };
          const r = p7.findRecipient(own.cert);
          if (!r) { info.problem = "This message is encrypted for a different certificate than yours."; break; }
          p7.decrypt(r, own.key);
          const inner = crlf(p7.content.getBytes());
          raw = `${fs.filter((f) => !/^content-/i.test(f)).join("\r\n")}\r\n${inner}`;
          continue;
        } catch { info.problem = "This encrypted message couldn't be opened."; break; }
      }
      if (type === "multipart/signed" && /pkcs7-signature/i.test(param(ct, "protocol") ?? "")) {
        touched = true; info.signed = true;
        const parts = multipartParts(crlf(body), param(ct, "boundary") ?? "");
        if (!parts) { info.valid = false; info.problem = "The signed message is damaged."; break; }
        const sp = splitMessage(parts.second);
        const v = verifyDetached(parts.first, forge.util.decode64(sp.body.replace(/\s+/g, "")));
        info.valid = v.valid; if (v.problem) info.problem = v.problem;
        if (v.signer) {
          const email = (v.signer.subjectAltName ?? "").match(/email:([^,\s]+)/i)?.[1] ?? /emailAddress=([^\n,]+)/i.exec(v.signer.subject)?.[1] ?? null;
          info.signer = email?.toLowerCase() ?? null;
          info.trusted = chainsToRoot(v.signer, v.certs);
          if (from && !certEmail(v.signer, from)) { info.valid = false; info.problem = `Signed with a certificate for ${email ?? "someone else"}, not the sender ${from}.`; }
          else if (v.valid && from && new Date(v.signer.validTo) > new Date())
            await this.db.query(
              `INSERT INTO smime_peer_certs (mailbox_id, address, cert_pem, not_after) VALUES ($1, $2, $3, $4)
               ON CONFLICT (mailbox_id, address) DO UPDATE SET cert_pem = EXCLUDED.cert_pem, not_after = EXCLUDED.not_after, seen_at = now()
               WHERE smime_peer_certs.not_after <= EXCLUDED.not_after`, [ctx.mailboxId, from.toLowerCase(), v.signer.toString(), new Date(v.signer.validTo)]);
        }
        // Read the signed part as the message (the signature itself isn't an attachment people need).
        raw = `${fs.filter((f) => !/^content-/i.test(f)).join("\r\n")}\r\n${parts.first}`;
        continue;
      }
      break;
    }
    return { source: touched ? Buffer.from(raw, "binary") : source, smime: touched ? info : null };
  }
}

export { pemOf };
