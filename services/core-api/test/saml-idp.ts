/**
 * A small SAML 2.0 identity provider for tests: metadata, HTTP-Redirect AuthnRequests, and signed answers posted back
 * (HTTP-POST binding), signed with RSA-SHA256 by xml-crypto. It stands in for Microsoft Entra ID, Okta, Google
 * Workspace or ADFS. Keys and certificates are made with openssl when it starts.
 *
 * In tests, set `next` to choose who signs in (and `opts` to tamper with the answer). With nothing set, /sso shows a
 * sign-in page with an email box, which the browser test fills in. Run on its own: node dist/test/saml-idp.js <port>
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { randomBytes } from "node:crypto";
import { SignedXml } from "xml-crypto";

export interface SamlUser { nameId: string; email?: string; name?: string; givenName?: string; surname?: string; nameIdFormat?: string }
export interface AnswerOpts {
  /** What the provider signs (default: the assertion). */
  sign?: "assertion" | "response" | "both" | "none";
  /** Sign with a key SampMail doesn't know. */
  wrongKey?: boolean;
  audience?: string; issuer?: string; inResponseTo?: string | null; destination?: string;
  /** Minutes from now the assertion stops being valid (negative: already expired). */
  validMinutes?: number;
  /** The provider refuses (e.g. the person isn't assigned to the app). */
  status?: "Requester" | "Responder";
  /** Change the signed email after signing (a forgery). */
  tamperEmail?: string;
  /** Signature wrapping: a second, unsigned assertion for someone else placed before the signed one. */
  wrap?: string;
}
export interface PendingRequest { id: string; acs: string; issuer: string; relayState: string | null }

export const keyPair = (cn: string) => {
  const dir = mkdtempSync(join(tmpdir(), "saml-idp-"));
  try {
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256", "-days", "30", "-subj", `/CN=${cn}`, "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem")], { stdio: "ignore" });
    return { key: readFileSync(join(dir, "k.pem"), "utf8"), cert: readFileSync(join(dir, "c.pem"), "utf8") };
  } finally { rmSync(dir, { recursive: true, force: true }); }
};
const b64cert = (pem: string) => pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export class TestSamlIdp {
  entityId = "";
  ssoUrl = "";
  metadataUrl = "";
  next: SamlUser | null = null;
  opts: AnswerOpts = {};
  readonly requests: PendingRequest[] = [];
  readonly signing = keyPair("SampMail Test IdP");
  private other = keyPair("Someone Else");
  private server!: Server;

  async start(port = 0) {
    this.server = createServer((req, res) => void this.handle(req, res).catch((e) => { res.statusCode = 500; res.end(String(e)); }));
    await new Promise<void>((r) => this.server.listen(port, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    this.entityId = `${base}/idp`; this.ssoUrl = `${base}/sso`; this.metadataUrl = `${base}/metadata`;
  }
  async stop() { await new Promise<void>((r) => this.server?.close(() => r())); }

  metadata(opts: { binding?: string; certs?: string[] } = {}) {
    const certs = opts.certs ?? [this.signing.cert];
    return `<?xml version="1.0"?>
<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" xmlns:ds="http://www.w3.org/2000/09/xmldsig#" entityID="${esc(this.entityId)}">
  <md:IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol" WantAuthnRequestsSigned="false">
    ${certs.map((c) => `<md:KeyDescriptor use="signing"><ds:KeyInfo><ds:X509Data><ds:X509Certificate>${b64cert(c)}</ds:X509Certificate></ds:X509Data></ds:KeyInfo></md:KeyDescriptor>`).join("\n    ")}
    <md:KeyDescriptor use="encryption"><ds:KeyInfo><ds:X509Data><ds:X509Certificate>${b64cert(this.other.cert)}</ds:X509Certificate></ds:X509Data></ds:KeyInfo></md:KeyDescriptor>
    <md:NameIDFormat>urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress</md:NameIDFormat>
    <md:SingleSignOnService Binding="${opts.binding ?? "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect"}" Location="${esc(this.ssoUrl)}"/>
    <md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="${esc(this.ssoUrl)}/post"/>
  </md:IDPSSODescriptor>
</md:EntityDescriptor>`;
  }

  /** Reads an AuthnRequest from a redirect URL (deflated, base64). */
  parseRequest(url: string): PendingRequest {
    const u = new URL(url);
    const xml = inflateRawSync(Buffer.from(u.searchParams.get("SAMLRequest") ?? "", "base64")).toString("utf8");
    const attr = (n: string) => new RegExp(`\\b${n}="([^"]*)"`).exec(xml)?.[1] ?? "";
    const issuer = /<(?:saml2?:)?Issuer[^>]*>([^<]*)</.exec(xml)?.[1] ?? "";
    return { id: attr("ID"), acs: attr("AssertionConsumerServiceURL"), issuer, relayState: u.searchParams.get("RelayState") };
  }

  /** The base64 SAMLResponse the provider would post back for this request. */
  answer(r: PendingRequest, who: SamlUser, o: AnswerOpts = {}): string {
    const now = new Date(), until = new Date(now.getTime() + (o.validMinutes ?? 5) * 60_000);
    const iso = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, "Z");
    const respId = `_r${randomBytes(16).toString("hex")}`, asrtId = `_a${randomBytes(16).toString("hex")}`;
    const irt = o.inResponseTo === null ? "" : ` InResponseTo="${esc(o.inResponseTo ?? r.id)}"`;
    const issuer = esc(o.issuer ?? this.entityId), audience = esc(o.audience ?? r.issuer);
    const attrs: [string, string | undefined][] = [
      ["http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress", who.email],
      ["http://schemas.microsoft.com/identity/claims/displayname", who.name],
      ["http://schemas.xmlsoap.org/ws/2005/05/identity/claims/givenname", who.givenName],
      ["http://schemas.xmlsoap.org/ws/2005/05/identity/claims/surname", who.surname],
    ];
    const assertion = (id: string, u: SamlUser) => `<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${id}" Version="2.0" IssueInstant="${iso(now)}"><saml:Issuer>${issuer}</saml:Issuer><saml:Subject><saml:NameID Format="${u.nameIdFormat ?? "urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress"}">${esc(u.nameId)}</saml:NameID><saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData${irt} NotOnOrAfter="${iso(until)}" Recipient="${esc(r.acs)}"/></saml:SubjectConfirmation></saml:Subject><saml:Conditions NotBefore="${iso(new Date(now.getTime() - 30_000))}" NotOnOrAfter="${iso(until)}"><saml:AudienceRestriction><saml:Audience>${audience}</saml:Audience></saml:AudienceRestriction></saml:Conditions><saml:AuthnStatement AuthnInstant="${iso(now)}" SessionIndex="${id}"><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement><saml:AttributeStatement>${attrs.filter(([, v]) => v).map(([n, v]) => `<saml:Attribute Name="${n}"><saml:AttributeValue>${esc(v!)}</saml:AttributeValue></saml:Attribute>`).join("")}</saml:AttributeStatement></saml:Assertion>`;
    const status = o.status
      ? `<samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:${o.status}"><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:RequestDenied"/></samlp:StatusCode><samlp:StatusMessage>User is not assigned to this application</samlp:StatusMessage></samlp:Status>`
      : `<samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>`;
    let xml = `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${respId}" Version="2.0" IssueInstant="${iso(now)}" Destination="${esc(o.destination ?? r.acs)}"${irt}><saml:Issuer>${issuer}</saml:Issuer>${status}${o.status ? "" : assertion(asrtId, who)}</samlp:Response>`;
    const key = o.wrongKey ? this.other : this.signing;
    const sign = (doc: string, id: string, after: string) => {
      const sig = new SignedXml({ privateKey: key.key, publicCert: key.cert, signatureAlgorithm: "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256", canonicalizationAlgorithm: "http://www.w3.org/2001/10/xml-exc-c14n#" });
      sig.addReference({ xpath: `//*[@ID='${id}']`, digestAlgorithm: "http://www.w3.org/2001/04/xmlenc#sha256", transforms: ["http://www.w3.org/2000/09/xmldsig#enveloped-signature", "http://www.w3.org/2001/10/xml-exc-c14n#"] });
      sig.computeSignature(doc, { location: { reference: after, action: "after" } });
      return sig.getSignedXml();
    };
    const mode = o.sign ?? "assertion";
    if (!o.status && (mode === "assertion" || mode === "both")) xml = sign(xml, asrtId, `//*[@ID='${asrtId}']/*[local-name(.)='Issuer']`);
    if (mode === "response" || mode === "both") xml = sign(xml, respId, `//*[@ID='${respId}']/*[local-name(.)='Issuer']`);
    if (o.tamperEmail && who.email) xml = xml.split(esc(who.email)).join(esc(o.tamperEmail));
    if (o.wrap) {
      // Classic signature wrapping: an evil assertion first, the genuine signed one tucked away inside it.
      const signed = /<saml:Assertion[\s\S]*<\/saml:Assertion>/.exec(xml)![0];
      const evil = assertion(`_evil${randomBytes(8).toString("hex")}`, { nameId: o.wrap, email: o.wrap });
      xml = xml.replace(signed, evil.replace("</saml:Subject>", `</saml:Subject><saml:Advice>${signed}</saml:Advice>`));
    }
    return Buffer.from(xml).toString("base64");
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const u = new URL(req.url ?? "/", this.entityId);
    if (u.pathname === "/metadata") { res.setHeader("content-type", "application/samlmetadata+xml"); return res.end(this.metadata()); }
    if (u.pathname === "/sso" && req.method === "GET") {
      const r = this.parseRequest(u.href);
      this.requests.push(r);
      if (this.next) return this.post(res, r, this.next);
      // No one chosen: a sign-in page, like a real provider's.
      res.setHeader("content-type", "text/html; charset=utf-8");
      return res.end(`<!doctype html><title>Test IdP sign-in</title><h1>Test identity provider (SAML)</h1>
        <form method="post" action="/sso/login"><input type="hidden" name="req" value="${esc(Buffer.from(JSON.stringify(r)).toString("base64"))}">
        <label>Email <input name="email" id="idp-email" type="email"></label><button id="idp-continue">Continue</button></form>`);
    }
    if (u.pathname === "/sso/login" && req.method === "POST") {
      let body = ""; for await (const c of req) body += c;
      const f = new URLSearchParams(body);
      const r = JSON.parse(Buffer.from(f.get("req") ?? "", "base64").toString("utf8")) as PendingRequest;
      const email = f.get("email") ?? "";
      return this.post(res, r, { nameId: email, email, name: email.split("@")[0] });
    }
    res.statusCode = 404; res.end("not found");
  }

  /** HTTP-POST binding: a page that posts the answer to SampMail straight away. */
  private post(res: ServerResponse, r: PendingRequest, who: SamlUser) {
    const resp = this.answer(r, who, this.opts);
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(`<!doctype html><title>Signing in…</title><body onload="document.forms[0].submit()"><form method="post" action="${esc(r.acs)}">
      <input type="hidden" name="SAMLResponse" value="${resp}">${r.relayState ? `<input type="hidden" name="RelayState" value="${esc(r.relayState)}">` : ""}<noscript><button>Continue</button></noscript></form></body>`);
  }
}

if (process.argv[1]?.endsWith("saml-idp.js") && process.argv[2]) {
  const idp = new TestSamlIdp();
  await idp.start(Number(process.argv[2]));
  console.log(`Test SAML IdP: metadata ${idp.metadataUrl}`);
}
