/**
 * A small OpenID Connect provider for tests: discovery, JWKS, authorisation code flow with PKCE, client_secret_post and
 * client_secret_basic, RS256 ID tokens. It stands in for Microsoft Entra ID / Google Workspace / Okta in tests.
 *
 * In tests, set `next` to choose who signs in (or `deny` to refuse). With nothing set, /authorize shows a sign-in page
 * with an email box, which the browser test fills in. Run on its own: node dist/test/oidc-provider.js <port> <client-id> <secret>
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createHash, randomBytes } from "node:crypto";
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK } from "jose";

export interface IdpUser { sub: string; email?: string; name?: string; email_verified?: boolean; preferred_username?: string }
interface Pending { clientId: string; redirectUri: string; nonce: string; challenge: string; user: IdpUser }

export class TestIdp {
  issuer = "";
  next: IdpUser | null = null;
  deny = false;
  /** Tamper with the next ID token, to check the API refuses it. */
  tamper: { nonce?: string; aud?: string; iss?: string; expired?: boolean } | null = null;
  readonly requests: string[] = [];
  private server!: Server;
  private key!: CryptoKey;
  private jwk!: JWK;
  private codes = new Map<string, Pending>();
  private waiting = new Map<string, Omit<Pending, "user"> & { state: string }>();

  constructor(public clientId: string, public clientSecret: string) {}

  async start(port = 0) {
    const kp = await generateKeyPair("RS256", { extractable: true });
    this.key = kp.privateKey;
    this.jwk = { ...(await exportJWK(kp.publicKey)), kid: "test-1", alg: "RS256", use: "sig" };
    this.server = createServer((req, res) => void this.handle(req, res).catch((e) => { res.statusCode = 500; res.end(String(e)); }));
    await new Promise<void>((r) => this.server.listen(port, "127.0.0.1", r));
    this.issuer = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }
  stop() { return new Promise<void>((r) => this.server.close(() => r())); }

  private async body(req: IncomingMessage) {
    let s = ""; for await (const c of req) s += c;
    return new URLSearchParams(s);
  }
  private json(res: ServerResponse, status: number, v: unknown) { res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(v)); }

  private redirectWithCode(res: ServerResponse, p: Omit<Pending, "user">, state: string, user: IdpUser) {
    const code = randomBytes(16).toString("base64url");
    this.codes.set(code, { ...p, user });
    const u = new URL(p.redirectUri); u.searchParams.set("code", code); u.searchParams.set("state", state);
    res.writeHead(302, { location: u.href }); res.end();
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url!, this.issuer);
    this.requests.push(`${req.method} ${url.pathname}`);
    if (url.pathname === "/.well-known/openid-configuration") return this.json(res, 200, {
      issuer: this.issuer, authorization_endpoint: `${this.issuer}/authorize`, token_endpoint: `${this.issuer}/token`, jwks_uri: `${this.issuer}/jwks`,
      response_types_supported: ["code"], subject_types_supported: ["public"], id_token_signing_alg_values_supported: ["RS256"],
      token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic"], code_challenge_methods_supported: ["S256"], scopes_supported: ["openid", "email", "profile"],
    });
    if (url.pathname === "/jwks") return this.json(res, 200, { keys: [this.jwk] });
    if (url.pathname === "/authorize" && req.method === "GET") {
      const q = url.searchParams;
      const redirectUri = q.get("redirect_uri")!;
      if (q.get("client_id") !== this.clientId) return this.json(res, 400, { error: "unauthorized_client" });
      if (q.get("response_type") !== "code" || q.get("code_challenge_method") !== "S256" || !q.get("code_challenge") || !q.get("nonce")) return this.json(res, 400, { error: "invalid_request" });
      const p = { clientId: this.clientId, redirectUri, nonce: q.get("nonce")!, challenge: q.get("code_challenge")! };
      if (this.deny) {
        const u = new URL(redirectUri); u.searchParams.set("error", "access_denied"); u.searchParams.set("state", q.get("state")!);
        res.writeHead(302, { location: u.href }); return res.end();
      }
      if (this.next) return this.redirectWithCode(res, p, q.get("state")!, this.next);
      const id = randomBytes(8).toString("hex");
      this.waiting.set(id, { ...p, state: q.get("state")! });
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(`<!doctype html><html><head><title>Acme sign-in</title><style>body{font:16px system-ui;background:#f3f4f8;display:grid;place-items:center;height:100vh;margin:0}form{background:#fff;padding:32px;border-radius:12px;box-shadow:0 4px 24px #0002;display:grid;gap:12px;width:320px}input,button{font:inherit;padding:10px;border-radius:6px;border:1px solid #ccd}button{background:#2b4bd8;color:#fff;border:0}</style></head>
<body><form method="post" action="/authorize/done"><h2 style="margin:0">Acme Corp sign-in</h2><p style="margin:0;color:#556">Test identity provider</p>
<input type="hidden" name="id" value="${id}"><label>Work email <input id="idp-email" name="email" value="${(q.get("login_hint") ?? "").replace(/[^\w@.+-]/g, "")}"></label>
<label>Name <input id="idp-name" name="name" value="Test Person"></label><button type="submit">Sign in</button></form></body></html>`);
    }
    if (url.pathname === "/authorize/done" && req.method === "POST") {
      const b = await this.body(req);
      const w = this.waiting.get(b.get("id") ?? ""); if (!w) return this.json(res, 400, { error: "invalid_request" });
      this.waiting.delete(b.get("id")!);
      const email = b.get("email") ?? "";
      return this.redirectWithCode(res, w, w.state, { sub: createHash("sha256").update(email).digest("hex").slice(0, 16), email, name: b.get("name") ?? email, email_verified: true });
    }
    if (url.pathname === "/token" && req.method === "POST") {
      const b = await this.body(req);
      let id = b.get("client_id"), secret = b.get("client_secret");
      const basic = /^Basic (.+)$/.exec(req.headers.authorization ?? "");
      if (basic) [id, secret] = Buffer.from(basic[1], "base64").toString().split(":").map(decodeURIComponent);
      if (id !== this.clientId || secret !== this.clientSecret) return this.json(res, 401, { error: "invalid_client" });
      const p = this.codes.get(b.get("code") ?? "");
      this.codes.delete(b.get("code") ?? "");
      if (!p || b.get("grant_type") !== "authorization_code" || b.get("redirect_uri") !== p.redirectUri) return this.json(res, 400, { error: "invalid_grant" });
      if (createHash("sha256").update(b.get("code_verifier") ?? "").digest("base64url") !== p.challenge) return this.json(res, 400, { error: "invalid_grant", error_description: "PKCE" });
      const t = this.tamper ?? {}; this.tamper = null;
      const now = Math.floor(Date.now() / 1000);
      const idToken = await new SignJWT({ nonce: t.nonce ?? p.nonce, ...p.user })
        .setProtectedHeader({ alg: "RS256", kid: "test-1" }).setIssuer(t.iss ?? this.issuer).setAudience(t.aud ?? this.clientId).setSubject(p.user.sub)
        .setIssuedAt(t.expired ? now - 7200 : now).setExpirationTime(t.expired ? now - 3600 : now + 600).sign(this.key);
      return this.json(res, 200, { access_token: randomBytes(16).toString("hex"), token_type: "Bearer", expires_in: 600, id_token: idToken });
    }
    this.json(res, 404, { error: "not_found" });
  }
}

if (process.argv[1]?.endsWith("oidc-provider.js") && process.argv[2]) {
  const idp = await new TestIdp(process.argv[3] ?? "sampmail", process.argv[4] ?? "test-secret").start(Number(process.argv[2]));
  console.log(`test identity provider on ${idp.issuer}`);
}
