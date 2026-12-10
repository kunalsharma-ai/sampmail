import { createServer, type Server } from "node:http";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/**
 * A stand-in for HashiCorp Vault / OpenBao's Transit engine (same request and response shapes, real AES-GCM), for
 * testing customer-held keys. Tokens and keys live in memory; revoke() and disable() act like the customer cutting
 * SampMail off.
 */
export async function startVaultStub(opts: { token: string; key: string }) {
  const tokens = new Set([opts.token]);
  const keys = new Map<string, Buffer[]>([[opts.key, [randomBytes(32)]]]);
  const calls: string[] = [];
  const enc = (name: string, plain: Buffer, ctx: Buffer) => {
    const vs = keys.get(name)!, v = vs.length, iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", vs[v - 1], iv); c.setAAD(ctx);
    const ct = Buffer.concat([c.update(plain), c.final()]);
    return `vault:v${v}:${Buffer.concat([iv, c.getAuthTag(), ct]).toString("base64")}`;
  };
  const dec = (name: string, ciphertext: string, ctx: Buffer) => {
    const m = /^vault:v(\d+):(.+)$/.exec(ciphertext);
    if (!m) throw new Error("invalid ciphertext");
    const k = keys.get(name)![Number(m[1]) - 1];
    if (!k) throw new Error("invalid key version");
    const b = Buffer.from(m[2], "base64");
    const d = createDecipheriv("aes-256-gcm", k, b.subarray(0, 12)); d.setAAD(ctx); d.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([d.update(b.subarray(28)), d.final()]);
  };
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const send = (status: number, data: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(data)); };
      calls.push(`${req.method} ${req.url}`);
      if (!tokens.has(String(req.headers["x-vault-token"] ?? ""))) return send(403, { errors: ["permission denied"] });
      const m = /^\/v1\/transit\/(encrypt|decrypt|rewrap|keys)\/([^/]+)$/.exec(req.url ?? "");
      const name = m ? decodeURIComponent(m[2]) : "";
      if (!m || !keys.has(name)) return send(404, { errors: [] });
      try {
        const b = body ? JSON.parse(body) : {};
        const ctx = Buffer.from(b.context ?? "", "base64");
        if (m[1] === "keys") return send(200, { data: { type: "aes256-gcm96", latest_version: keys.get(name)!.length, derived: false } });
        if (m[1] === "encrypt") return send(200, { data: { ciphertext: enc(name, Buffer.from(b.plaintext, "base64"), ctx), key_version: keys.get(name)!.length } });
        if (m[1] === "decrypt") return send(200, { data: { plaintext: dec(name, b.ciphertext, ctx).toString("base64") } });
        return send(200, { data: { ciphertext: enc(name, dec(name, b.ciphertext, ctx), ctx) } });
      } catch (e) { return send(400, { errors: [(e as Error).message] }); }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}`, calls,
    addToken: (t: string) => tokens.add(t),
    revoke: (t: string) => tokens.delete(t),
    rotateKey: () => keys.get(opts.key)!.push(randomBytes(32)),
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
