import { HttpException, Inject, Injectable } from "@nestjs/common";
import type { Request, Response } from "express";
import { createHash } from "node:crypto";
import { DOMParser } from "@xmldom/xmldom";

/** The parts of a DOM element the parser gives us that this file uses. */
interface Element { namespaceURI: string | null; localName: string | null; textContent: string | null; firstChild: Node | null; getAttribute(n: string): string | null }
interface Node { nodeType: number; nextSibling: Node | null }
import { Db } from "../db/db.service.js";
import { Throttle } from "../common/throttle.js";
import { CONFIG, type Config } from "../config.js";
import { verifySha512Crypt } from "../crypto/sha512-crypt.js";
import { DavStore, type Collection, type DavObject, type Kind } from "./store.js";
import { overlaps, readDate, validZone } from "./ical.js";
import { parse, first } from "./content-lines.js";

const NS = { D: "DAV:", C: "urn:ietf:params:xml:ns:carddav", CAL: "urn:ietf:params:xml:ns:caldav", CS: "http://calendarserver.org/ns/", A: "http://apple.com/ns/ical/" } as const;
const PREFIX: Record<string, string> = { [NS.D]: "d", [NS.C]: "card", [NS.CAL]: "cal", [NS.CS]: "cs", [NS.A]: "x1" };
const ROOT = "/dav";
const MAX_FAILURES = 10;

interface Mbx { id: string; address: string; name: string }
type PropName = { ns: string; local: string };
/** A property's XML content, or undefined when the resource doesn't have it. */
type Getter = (p: PropName) => string | undefined;

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const enc = (s: string) => encodeURIComponent(s).replace(/%40/g, "@");
const tag = (p: PropName, inner?: string) => { const x = `${PREFIX[p.ns] ?? "x0"}:${p.local}`; return inner === undefined || inner === "" ? `<${x}/>` : `<${x}>${inner}</${x}>`; };
const xmlns = `xmlns:d="DAV:" xmlns:card="${NS.C}" xmlns:cal="${NS.CAL}" xmlns:cs="${NS.CS}" xmlns:x1="${NS.A}"`;

class DavError extends Error { constructor(readonly status: number, message: string, readonly headers: Record<string, string> = {}) { super(message); } }

/**
 * CardDAV (RFC 6352) and CalDAV (RFC 4791) for mailboxes, with WebDAV sync (RFC 6578). People sign in with their mailbox
 * address and password (HTTP Basic, over HTTPS), the same as for IMAP.
 *   /dav/principals/<address>/   /dav/addressbooks/<address>/<book>/<item>.vcf   /dav/calendars/<address>/<calendar>/<item>.ics
 */
@Injectable()
export class DavServer {
  private verified = new Map<string, number>();

  constructor(private db: Db, private store: DavStore, private throttle: Throttle, @Inject(CONFIG) _config: Config) {}

  async handle(req: Request, res: Response) {
    try { await this.route(req, res); }
    catch (e) {
      if (e instanceof DavError) { for (const [k, v] of Object.entries(e.headers)) res.setHeader(k, v); res.status(e.status).type("text/plain").send(e.message); return; }
      if (e instanceof HttpException) { const b = e.getResponse() as { message?: string; error?: string }; res.status(e.getStatus()).type("text/plain").send(b?.message ?? e.message); return; }
      throw e;
    }
  }

  // ---------------------------------------------------------------- auth

  private async auth(req: Request): Promise<Mbx> {
    const unauth = () => new DavError(401, "Sign in with your mailbox address and mailbox password.", { "WWW-Authenticate": 'Basic realm="SampMail", charset="UTF-8"' });
    const m = /^Basic\s+(\S+)$/i.exec(req.headers.authorization ?? "");
    if (!m) throw unauth();
    const raw = Buffer.from(m[1], "base64").toString("utf8");
    const i = raw.indexOf(":");
    if (i < 0) throw unauth();
    const address = raw.slice(0, i).trim().toLowerCase(), password = raw.slice(i + 1);
    try { await this.throttle.check(`dav:${address}`, MAX_FAILURES, "Too many wrong attempts. Wait 15 minutes."); }
    catch { throw new DavError(429, "Too many wrong attempts. Wait 15 minutes.", { "Retry-After": "900" }); }
    const mb = await this.db.one(
      `SELECT m.id, m.address::text, m.name, m.password_hash FROM mailboxes m JOIN domains d ON d.id = m.domain_id WHERE m.address = $1 AND m.status = 'active' AND d.verified_at IS NOT NULL`, [address]);
    // Checking a 100,000-round hash is slow on purpose, so a recent success is remembered (for this password hash only).
    const k = createHash("sha256").update(`${address}\0${password}\0${mb?.password_hash ?? ""}`).digest("base64");
    const ok = !!mb && ((this.verified.get(k) ?? 0) > Date.now() || verifySha512Crypt(password, mb.password_hash));
    if (!ok) { await this.throttle.hit(`dav:${address}`, 15 * 60_000); throw unauth(); }
    if (this.verified.size > 5000) this.verified.clear();
    this.verified.set(k, Date.now() + 10 * 60_000);
    return { id: mb.id, address: mb.address, name: mb.name };
  }

  // ---------------------------------------------------------------- routing

  private async route(req: Request, res: Response) {
    const path = decodeURIComponent(req.path === "/" && req.baseUrl ? req.baseUrl : req.baseUrl + req.path);
    res.setHeader("DAV", "1, 3, addressbook, calendar-access, extended-mkcol");
    if (path.startsWith("/.well-known/")) { res.redirect(301, `${ROOT}/`); return; }
    if (req.method === "OPTIONS") {
      res.setHeader("Allow", "OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, REPORT, MKCOL, MKCALENDAR");
      res.status(200).end(); return;
    }
    const me = await this.auth(req);
    const seg = path.slice(ROOT.length).split("/").filter(Boolean);
    const body = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : typeof req.body === "string" ? req.body : "";
    const depth = String(req.headers.depth ?? (req.method === "PROPFIND" ? "1" : "0"));

    if (seg.length && seg[0] !== "principals" && seg[0] !== "addressbooks" && seg[0] !== "calendars") throw new DavError(404, "Not found");
    if (seg.length >= 2 && seg[1].toLowerCase() !== me.address) throw new DavError(403, "That belongs to another mailbox.");
    const kind: Kind | null = seg[0] === "addressbooks" ? "addressbook" : seg[0] === "calendars" ? "calendar" : null;

    // Root, principal and home sets.
    if (seg.length <= 2 || seg[0] === "principals") {
      if (seg[0] === "principals" && seg.length > 2) throw new DavError(404, "Not found");
      if (req.method !== "PROPFIND") throw new DavError(405, "Not allowed here", { Allow: "OPTIONS, PROPFIND" });
      const href = seg.length === 0 ? `${ROOT}/` : seg[0] === "principals" ? (seg.length === 1 ? `${ROOT}/principals/` : this.principal(me)) : `${ROOT}/${seg[0]}/${enc(me.address)}/`;
      const responses = [this.response(href, this.parsePropfind(body), this.homeProps(me, seg, href))];
      if (depth !== "0" && kind && seg.length === 2) {
        for (const c of await this.store.collections(me.id, kind)) responses.push(this.response(this.collHref(me, c), this.parsePropfind(body), this.collProps(me, c)));
      }
      return this.multistatus(res, responses);
    }

    const slug = seg[2];
    if (!/^[A-Za-z0-9._-]{1,100}$/.test(slug)) throw new DavError(404, "Not found");
    const coll = await this.store.collection(me.id, kind!, slug);

    if (seg.length === 3) {
      switch (req.method) {
        case "MKCOL": case "MKCALENDAR": return this.mkcol(res, me, kind!, slug, coll, body, req.method);
        case "DELETE":
          if (!coll) throw new DavError(404, "Not found");
          if ((await this.store.collections(me.id, kind!)).length <= 1) throw new DavError(403, "Keep at least one.");
          await this.store.deleteCollection(coll); res.status(204).end(); return;
      }
      if (!coll) throw new DavError(404, "Not found");
      switch (req.method) {
        case "PROPFIND": {
          const want = this.parsePropfind(body);
          const responses = [this.response(this.collHref(me, coll), want, this.collProps(me, coll))];
          if (depth !== "0") for (const o of await this.store.objects(coll, { includeData: this.wantsData(want) })) responses.push(this.response(this.objHref(me, coll, o.name), want, this.objProps(coll, o)));
          return this.multistatus(res, responses);
        }
        case "PROPPATCH": return this.proppatch(res, me, coll, body);
        case "REPORT": return this.report(res, me, coll, body);
        case "GET": case "HEAD": res.status(200).type("text/plain").send(`${coll.name}\n`); return;
        default: throw new DavError(405, "Not allowed on a collection");
      }
    }

    if (seg.length !== 4 || !coll) throw new DavError(404, "Not found");
    const name = seg[3];
    if (name.length > 255 || /[\x00-\x1f]/.test(name)) throw new DavError(400, "Bad name");
    switch (req.method) {
      case "GET": case "HEAD": {
        const o = await this.store.object(coll, name);
        if (!o) throw new DavError(404, "Not found");
        res.setHeader("ETag", o.etag); res.setHeader("Content-Type", this.ctype(coll));
        if (req.headers["if-none-match"] === o.etag) { res.status(304).end(); return; }
        res.status(200).send(req.method === "HEAD" ? undefined : o.data); return;
      }
      case "PUT": {
        if (!body.trim()) throw new DavError(400, "Empty body");
        const r = await this.store.put(coll, name, body, { ifMatch: (req.headers["if-match"] as string) ?? null, ifNoneMatch: (req.headers["if-none-match"] as string) ?? null })
          .catch((e) => { if (e instanceof HttpException && e.getStatus() === 409) throw new DavError(409, "Another item here already has that UID."); throw e; });
        res.setHeader("ETag", r.etag); res.status(r.created ? 201 : 204).end(); return;
      }
      case "DELETE": await this.store.remove(coll, name, (req.headers["if-match"] as string) ?? null); res.status(204).end(); return;
      case "PROPFIND": {
        const o = await this.store.object(coll, name);
        if (!o) throw new DavError(404, "Not found");
        return this.multistatus(res, [this.response(this.objHref(me, coll, name), this.parsePropfind(body), this.objProps(coll, o))]);
      }
      default: throw new DavError(405, "Not allowed on an item");
    }
  }

  // ---------------------------------------------------------------- hrefs and properties

  private principal = (me: Mbx) => `${ROOT}/principals/${enc(me.address)}/`;
  private home = (me: Mbx, k: Kind) => `${ROOT}/${k === "addressbook" ? "addressbooks" : "calendars"}/${enc(me.address)}/`;
  private collHref = (me: Mbx, c: Collection) => `${this.home(me, c.kind)}${enc(c.slug)}/`;
  private objHref = (me: Mbx, c: Collection, name: string) => `${this.collHref(me, c)}${enc(name)}`;
  private ctype = (c: Collection) => (c.kind === "addressbook" ? "text/vcard; charset=utf-8" : "text/calendar; charset=utf-8");
  private privileges = () => ["read", "write", "write-properties", "write-content", "bind", "unbind", "read-current-user-privilege-set"].map((p) => `<d:privilege><d:${p}/></d:privilege>`).join("");

  private common(me: Mbx, p: PropName): string | undefined {
    if (p.ns === NS.D) {
      switch (p.local) {
        case "current-user-principal": return `<d:href>${this.principal(me)}</d:href>`;
        case "principal-URL": return `<d:href>${this.principal(me)}</d:href>`;
        case "owner": return `<d:href>${this.principal(me)}</d:href>`;
        case "current-user-privilege-set": return this.privileges();
        case "supported-report-set": return undefined;
      }
    }
    if (p.ns === NS.C && p.local === "addressbook-home-set") return `<d:href>${this.home(me, "addressbook")}</d:href>`;
    if (p.ns === NS.CAL && p.local === "calendar-home-set") return `<d:href>${this.home(me, "calendar")}</d:href>`;
    if (p.ns === NS.CAL && p.local === "calendar-user-address-set") return `<d:href>mailto:${esc(me.address)}</d:href><d:href>${this.principal(me)}</d:href>`;
    return undefined;
  }

  private homeProps(me: Mbx, seg: string[], href: string): Getter {
    const isPrincipal = href === this.principal(me);
    return (p) => {
      if (p.ns === NS.D && p.local === "resourcetype") return isPrincipal ? "<d:collection/><d:principal/>" : "<d:collection/>";
      if (p.ns === NS.D && p.local === "displayname") return esc(isPrincipal ? me.name || me.address : seg[0] === "addressbooks" ? "Address books" : seg[0] === "calendars" ? "Calendars" : "SampMail");
      if (p.ns === NS.CAL && p.local === "calendar-user-type" && isPrincipal) return "INDIVIDUAL";
      if (p.ns === NS.D && p.local === "principal-collection-set") return `<d:href>${ROOT}/principals/</d:href>`;
      return this.common(me, p);
    };
  }

  private collProps(me: Mbx, c: Collection): Getter {
    const book = c.kind === "addressbook";
    return (p) => {
      if (p.ns === NS.D) {
        switch (p.local) {
          case "resourcetype": return book ? "<d:collection/><card:addressbook/>" : "<d:collection/><cal:calendar/>";
          case "displayname": return esc(c.name);
          case "sync-token": return `http://sampmail.invalid/sync/${c.sync_token}`;
          case "getcontenttype": return book ? "text/vcard" : "text/calendar";
          case "supported-report-set":
            return ["sync-collection", ...(book ? ["card:addressbook-multiget", "card:addressbook-query"] : ["cal:calendar-multiget", "cal:calendar-query"])]
              .map((r) => `<d:supported-report><d:report>${r.includes(":") ? `<${r}/>` : `<d:${r}/>`}</d:report></d:supported-report>`).join("");
        }
      }
      if (p.ns === NS.CS && p.local === "getctag") return c.sync_token;
      if (book && p.ns === NS.C) {
        if (p.local === "addressbook-description") return esc(c.description);
        if (p.local === "supported-address-data") return '<card:address-data-type content-type="text/vcard" version="3.0"/><card:address-data-type content-type="text/vcard" version="4.0"/>';
        if (p.local === "max-resource-size") return "2097152";
      }
      if (!book && p.ns === NS.CAL) {
        if (p.local === "calendar-description") return esc(c.description);
        if (p.local === "supported-calendar-component-set") return (c.components.length ? c.components : ["VEVENT", "VTODO"]).map((x) => `<cal:comp name="${x}"/>`).join("");
        if (p.local === "supported-calendar-data") return '<cal:calendar-data content-type="text/calendar" version="2.0"/>';
        if (p.local === "max-resource-size") return "2097152";
        if (p.local === "calendar-timezone") return c.timezone ? esc(vtimezone(c.timezone)) : undefined;
        if (p.local === "schedule-calendar-transp") return "<cal:opaque/>";
      }
      if (!book && p.ns === NS.A && p.local === "calendar-color") return c.color ? esc(c.color) : undefined;
      if (!book && p.ns === NS.A && p.local === "calendar-order") return "1";
      return this.common(me, p);
    };
  }

  private objProps(c: Collection, o: DavObject, data?: string): Getter {
    return (p) => {
      if (p.ns === NS.D) {
        switch (p.local) {
          case "getetag": return esc(o.etag);
          case "getcontenttype": return this.ctype(c);
          case "resourcetype": return "";
          case "getlastmodified": return new Date(o.updated_at).toUTCString();
          case "getcontentlength": return String(Buffer.byteLength(o.data));
        }
      }
      if (c.kind === "addressbook" && p.ns === NS.C && p.local === "address-data") return esc(data ?? o.data);
      if (c.kind === "calendar" && p.ns === NS.CAL && p.local === "calendar-data") return esc(data ?? o.data);
      return undefined;
    };
  }

  private wantsData(want: PropName[] | "all") { return want === "all" || want.some((p) => p.local === "address-data" || p.local === "calendar-data" || p.local === "getcontentlength"); }

  // ---------------------------------------------------------------- XML

  private doc(body: string): Element | null {
    if (!body.trim()) return null;
    try {
      const d = new DOMParser({ errorHandler: (level: string) => { if (level !== "warning") throw new Error("bad xml"); } }).parseFromString(body, "application/xml");
      return d.documentElement as unknown as Element;
    } catch { throw new DavError(400, "That isn't valid XML."); }
  }
  private kids(e: Element | null | undefined): Element[] { const out: Element[] = []; if (!e) return out; for (let n = e.firstChild; n; n = n.nextSibling) if (n.nodeType === 1) out.push(n as unknown as Element); return out; }
  private child(e: Element | null | undefined, ns: string, local: string) { return this.kids(e).find((x) => x.namespaceURI === ns && x.localName === local); }

  private parsePropfind(body: string): PropName[] | "all" {
    const root = this.doc(body);
    if (!root) return "all";
    const prop = this.child(root, NS.D, "prop");
    if (!prop) return "all";
    return this.kids(prop).map((x) => ({ ns: x.namespaceURI ?? "", local: x.localName ?? "" }));
  }

  private static ALL: PropName[] = [
    { ns: NS.D, local: "resourcetype" }, { ns: NS.D, local: "displayname" }, { ns: NS.D, local: "getetag" }, { ns: NS.D, local: "getcontenttype" },
    { ns: NS.D, local: "current-user-principal" }, { ns: NS.CS, local: "getctag" }, { ns: NS.D, local: "sync-token" }, { ns: NS.A, local: "calendar-color" },
    { ns: NS.CAL, local: "supported-calendar-component-set" },
  ];

  private response(href: string, want: PropName[] | "all", get: Getter) {
    const list = want === "all" ? DavServer.ALL : want;
    const ok: string[] = [], missing: string[] = [];
    for (const p of list) {
      const v = get(p);
      if (v === undefined) { if (want !== "all") missing.push(tag(p)); } else ok.push(tag(p, v));
    }
    const ps = (inner: string[], status: string) => (inner.length ? `<d:propstat><d:prop>${inner.join("")}</d:prop><d:status>HTTP/1.1 ${status}</d:status></d:propstat>` : "");
    return `<d:response><d:href>${esc(href)}</d:href>${ps(ok, "200 OK")}${ps(missing, "404 Not Found")}${!ok.length && !missing.length ? "<d:propstat><d:prop/><d:status>HTTP/1.1 200 OK</d:status></d:propstat>" : ""}</d:response>`;
  }

  private multistatus(res: Response, responses: string[], extra = "") {
    res.status(207).type("application/xml; charset=utf-8").send(`<?xml version="1.0" encoding="utf-8"?>\n<d:multistatus ${xmlns}>${responses.join("")}${extra}</d:multistatus>`);
  }

  // ---------------------------------------------------------------- REPORT

  private async report(res: Response, me: Mbx, c: Collection, body: string) {
    const root = this.doc(body);
    if (!root) throw new DavError(400, "Missing report");
    const r = `${root.namespaceURI}|${root.localName}`;
    const want = this.parsePropfind(body);
    const hrefs = () => this.kids(root).filter((x) => x.namespaceURI === NS.D && x.localName === "href").map((x) => decodeURIComponent((x.textContent ?? "").trim()));
    const nameOf = (h: string) => { const prefix = decodeURIComponent(this.collHref(me, c)); const p = h.replace(/^https?:\/\/[^/]+/, ""); return p.startsWith(prefix) ? p.slice(prefix.length) : null; };

    if (r === `${NS.C}|addressbook-multiget` || r === `${NS.CAL}|calendar-multiget`) {
      const hs = hrefs(); const names = hs.map(nameOf).filter((x): x is string => !!x);
      const found = new Map((await this.store.objects(c, { names })).map((o) => [o.name, o]));
      return this.multistatus(res, hs.map((h) => {
        const n = nameOf(h); const o = n ? found.get(n) : undefined;
        return o ? this.response(this.objHref(me, c, o.name), want, this.objProps(c, o)) : `<d:response><d:href>${esc(h)}</d:href><d:status>HTTP/1.1 404 Not Found</d:status></d:response>`;
      }));
    }
    if (r === `${NS.C}|addressbook-query`) {
      const objs = await this.store.objects(c, { includeData: true });
      const filter = this.child(root, NS.C, "filter");
      const limit = Number(this.child(this.child(root, NS.C, "limit"), NS.C, "nresults")?.textContent ?? 0) || Infinity;
      const match = (o: DavObject) => this.cardMatches(filter, o.data);
      return this.multistatus(res, objs.filter(match).slice(0, limit).map((o) => this.response(this.objHref(me, c, o.name), want, this.objProps(c, o))));
    }
    if (r === `${NS.CAL}|calendar-query`) {
      const filter = this.child(root, NS.CAL, "filter");
      const comp = this.child(this.child(filter, NS.CAL, "comp-filter"), NS.CAL, "comp-filter");
      const compName = comp?.getAttribute("name")?.toUpperCase() ?? null;
      const tr = this.child(comp, NS.CAL, "time-range");
      const t = (a: string) => { const v = tr?.getAttribute(a); return v ? readDate({ name: "X", params: {}, value: v }, "UTC")?.at ?? null : null; };
      const from = t("start"), to = t("end");
      const objs = await this.store.objects(c, { includeData: this.wantsData(want) });
      const hit = objs.filter((o) => (!compName || o.component === compName) && (!tr || overlaps({ startsAt: o.starts_at, endsAt: o.ends_at, component: o.component }, from, to)));
      return this.multistatus(res, hit.map((o) => this.response(this.objHref(me, c, o.name), want, this.objProps(c, o))));
    }
    if (r === `${NS.D}|sync-collection`) {
      const tokenText = (this.child(root, NS.D, "sync-token")?.textContent ?? "").trim();
      let since = 0n;
      if (tokenText) {
        const m = /\/sync\/(\d+)$/.exec(tokenText);
        if (!m) return this.validSyncToken(res);
        since = BigInt(m[1]);
      }
      const ch = await this.store.changes(c, since);
      if (!ch) return this.validSyncToken(res);
      const live = ch.filter((x) => !x.deleted).map((x) => x.name);
      const objs = live.length ? new Map((await this.store.objects(c, { names: live, includeData: this.wantsData(want) })).map((o) => [o.name, o])) : new Map<string, DavObject>();
      const out = ch.map((x) => {
        const o = objs.get(x.name);
        if (x.deleted || !o) return since === 0n ? "" : `<d:response><d:href>${esc(this.objHref(me, c, x.name))}</d:href><d:status>HTTP/1.1 404 Not Found</d:status></d:response>`;
        return this.response(this.objHref(me, c, o.name), want, this.objProps(c, o));
      });
      return this.multistatus(res, out, `<d:sync-token>http://sampmail.invalid/sync/${c.sync_token}</d:sync-token>`);
    }
    throw new DavError(403, "That report isn't supported.");
  }

  private validSyncToken(res: Response) {
    res.status(403).type("application/xml; charset=utf-8").send(`<?xml version="1.0" encoding="utf-8"?>\n<d:error xmlns:d="DAV:"><d:valid-sync-token/></d:error>`);
  }

  /** addressbook-query: prop-filters with text-match on FN, EMAIL, TEL, NICKNAME… (anyof by default). */
  private cardMatches(filter: Element | undefined, vcard: string) {
    if (!filter) return true;
    const pfs = this.kids(filter).filter((x) => x.localName === "prop-filter");
    if (!pfs.length) return true;
    const card = parse(vcard);
    if (!card) return false;
    const test = filter.getAttribute("test") === "allof" ? "allof" : "anyof";
    const one = (pf: Element) => {
      const name = (pf.getAttribute("name") ?? "").toUpperCase();
      const values = card.props.filter((p) => p.name === name).map((p) => p.value.toLowerCase());
      if (this.child(pf, NS.C, "is-not-defined")) return values.length === 0;
      const tms = this.kids(pf).filter((x) => x.localName === "text-match");
      if (!tms.length) return values.length > 0;
      return tms.every((tm) => {
        const needle = (tm.textContent ?? "").toLowerCase(), how = tm.getAttribute("match-type") ?? "contains", neg = tm.getAttribute("negate-condition") === "yes";
        const hit = values.some((v) => how === "equals" ? v === needle : how === "starts-with" ? v.startsWith(needle) : how === "ends-with" ? v.endsWith(needle) : v.includes(needle));
        return neg ? !hit : hit;
      });
    };
    return test === "allof" ? pfs.every(one) : pfs.some(one);
  }

  // ---------------------------------------------------------------- MKCOL, PROPPATCH

  private propValues(root: Element | null) {
    const set = this.child(root, NS.D, "set");
    const prop = this.child(set, NS.D, "prop");
    const v: { name?: string; color?: string | null; description?: string; components?: string[]; timezone?: string | null; isBook?: boolean; isCal?: boolean } = {};
    const touched: PropName[] = [];
    for (const p of this.kids(prop)) {
      touched.push({ ns: p.namespaceURI ?? "", local: p.localName ?? "" });
      const text = (p.textContent ?? "").trim();
      if (p.namespaceURI === NS.D && p.localName === "displayname") v.name = text.slice(0, 200);
      if (p.namespaceURI === NS.A && p.localName === "calendar-color") v.color = /^#[0-9A-Fa-f]{6}([0-9A-Fa-f]{2})?$/.test(text) ? text.slice(0, 7) : null;
      if ((p.namespaceURI === NS.CAL && p.localName === "calendar-description") || (p.namespaceURI === NS.C && p.localName === "addressbook-description")) v.description = text.slice(0, 1000);
      if (p.namespaceURI === NS.CAL && p.localName === "supported-calendar-component-set") v.components = this.kids(p).map((x) => (x.getAttribute("name") ?? "").toUpperCase()).filter((x) => ["VEVENT", "VTODO", "VJOURNAL"].includes(x));
      if (p.namespaceURI === NS.CAL && p.localName === "calendar-timezone") { const tz = /TZID:([^\r\n]+)/.exec(text)?.[1]?.trim(); v.timezone = validZone(tz) ? tz! : null; }
      if (p.namespaceURI === NS.D && p.localName === "resourcetype") { v.isBook = !!this.child(p, NS.C, "addressbook"); v.isCal = !!this.child(p, NS.CAL, "calendar"); }
    }
    return { v, touched };
  }

  private async mkcol(res: Response, me: Mbx, kind: Kind, slug: string, existing: Collection | undefined, body: string, method: string) {
    if (existing) throw new DavError(405, "It already exists.");
    const root = this.doc(body);
    const { v } = this.propValues(root);
    if (method === "MKCOL" && kind === "addressbook" && root && !v.isBook) throw new DavError(403, "Only address books can be made here.");
    if (method === "MKCOL" && kind === "calendar" && !v.isCal) throw new DavError(403, "Use MKCALENDAR.");
    if (method === "MKCALENDAR" && kind !== "calendar") throw new DavError(403, "Calendars go under /dav/calendars/.");
    if ((await this.store.collections(me.id, kind)).length >= 50) throw new DavError(507, "At most 50.");
    await this.store.createCollection(me.id, kind, slug, { name: v.name ?? slug, color: v.color ?? null, components: v.components, description: v.description, timezone: v.timezone ?? null });
    res.status(201).end();
  }

  private async proppatch(res: Response, me: Mbx, c: Collection, body: string) {
    const root = this.doc(body);
    const { v, touched } = this.propValues(root);
    await this.store.updateCollection(c, { name: v.name, color: v.color, description: v.description, timezone: v.timezone });
    // Everything asked for is reported as set; properties SampMail doesn't keep are accepted and not stored.
    this.multistatus(res, [`<d:response><d:href>${esc(this.collHref(me, c))}</d:href><d:propstat><d:prop>${touched.map((p) => tag(p)).join("")}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`]);
  }
}

/** A minimal VTIMEZONE wrapper naming the zone (clients resolve TZIDs from their own database). */
function vtimezone(tz: string) {
  return `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//SampMail//EN\r\nBEGIN:VTIMEZONE\r\nTZID:${tz}\r\nEND:VTIMEZONE\r\nEND:VCALENDAR\r\n`;
}

void first;
