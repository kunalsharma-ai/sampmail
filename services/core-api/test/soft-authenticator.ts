/**
 * A software passkey for tests: makes real WebAuthn registration and sign-in responses (P-256 key, "none"
 * attestation) the way a phone or laptop would, so the API's checks run unchanged.
 */
import { createHash, createSign, generateKeyPairSync, randomBytes, type KeyObject } from "node:crypto";
import { isoCBOR } from "@simplewebauthn/server/helpers";

const b64u = (b: Buffer | Uint8Array) => Buffer.from(b).toString("base64url");
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest();

export class SoftPasskey {
  readonly id = randomBytes(32);
  private key: KeyObject;
  private pub: { x: Buffer; y: Buffer };
  counter = 0;
  userHandle: string | null = null;
  constructor(public origin: string, public rpId = new URL(origin).hostname) {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    this.key = privateKey;
    const jwk = publicKey.export({ format: "jwk" });
    this.pub = { x: Buffer.from(jwk.x!, "base64url"), y: Buffer.from(jwk.y!, "base64url") };
  }
  get credentialId() { return b64u(this.id); }

  private authData(attested: boolean, flags = 0x05) {
    this.counter++;
    const head = Buffer.concat([sha(this.rpId), Buffer.from([attested ? flags | 0x40 : flags]), Buffer.from([0, 0, 0, this.counter])]);
    if (!attested) return head;
    const cose = Buffer.from(isoCBOR.encode(new Map<number, number | Uint8Array>([[1, 2], [3, -7], [-1, 1], [-2, this.pub.x], [-3, this.pub.y]])));
    const len = Buffer.alloc(2); len.writeUInt16BE(this.id.length);
    return Buffer.concat([head, Buffer.alloc(16), len, this.id, cose]);
  }

  /** Answer to registration options (`options.challenge`, `options.user.id`). */
  create(options: { challenge: string; user: { id: string } }, over: { origin?: string } = {}) {
    this.userHandle = options.user.id;
    const clientData = Buffer.from(JSON.stringify({ type: "webauthn.create", challenge: options.challenge, origin: over.origin ?? this.origin, crossOrigin: false }));
    const att = Buffer.from(isoCBOR.encode(new Map<string, never>([["fmt", "none" as never], ["attStmt", new Map() as never], ["authData", this.authData(true) as never]])));
    return { id: this.credentialId, rawId: this.credentialId, type: "public-key", clientExtensionResults: {}, authenticatorAttachment: "platform",
      response: { clientDataJSON: b64u(clientData), attestationObject: b64u(att), transports: ["internal"] } };
  }

  /** Answer to sign-in options. `flags` 0x01 means the person wasn't verified (no screen lock). */
  get(options: { challenge: string }, over: { origin?: string; flags?: number; userHandle?: string | null } = {}) {
    const clientData = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: options.challenge, origin: over.origin ?? this.origin, crossOrigin: false }));
    const authData = this.authData(false, over.flags ?? 0x05);
    const sig = createSign("sha256").update(Buffer.concat([authData, sha(clientData)])).sign(this.key);
    const handle = over.userHandle === undefined ? this.userHandle : over.userHandle;
    return { id: this.credentialId, rawId: this.credentialId, type: "public-key", clientExtensionResults: {}, authenticatorAttachment: "platform",
      response: { clientDataJSON: b64u(clientData), authenticatorData: b64u(authData), signature: b64u(sig), ...(handle ? { userHandle: handle } : {}) } };
  }
}
