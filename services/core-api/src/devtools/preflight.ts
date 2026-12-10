import { BadRequestException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { Parser } from "htmlparser2";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import { caniemail } from "caniemail";

type EmailClient = ReturnType<typeof caniemail>["issues"]["errors"] extends Map<infer K, unknown> ? K : never;
import { CONFIG, type Config } from "../config.js";
import { Db } from "../db/db.service.js";
import { AccessService, CAN } from "../orgs/access.service.js";
import type { AuthUser } from "../common/auth.js";
import { htmlToText, render } from "../mailer/render.js";
import { isPrivateAddress } from "../mailer/webhooks.js";

/**
 * Email preflight scanner and rendering lab.
 *
 * Preflight reads a draft the way receivers and mail apps will: size (Gmail clips past 102 KB), the text part, images
 * and alt text, every link (shorteners, plain http, link text that names another site), elements mail apps remove,
 * merge tags left unfilled, unsubscribe for bulk mail, the sender domain's SPF/DKIM/DMARC, and optionally a real
 * spam score from Rspamd (the filter SampMail's mail servers run) and a live check that each link answers.
 *
 * The rendering lab checks the HTML and CSS against caniemail.com's support data for each mail app, and lists what
 * each app will ignore. Previews in the web app apply those findings; they are an approximation from published
 * support data, not screenshots taken inside each app, and say so.
 */

export type Level = "good" | "info" | "warn" | "danger";
export interface Finding { id: string; area: "content" | "links" | "images" | "compatibility" | "sender" | "spam" | "accessibility"; level: Level; message: string; fix?: string }

const GMAIL_CLIP = 102 * 1024;
const SHORTENERS = /^(bit\.ly|tinyurl\.com|goo\.gl|t\.co|ow\.ly|is\.gd|buff\.ly|rebrand\.ly|cutt\.ly|shorturl\.at|tiny\.cc|rb\.gy|s\.id|t\.ly|bl\.ink|lnkd\.in)$/i;
const SPAMMY = ["100% free", "act now", "apply now", "buy now", "cash bonus", "click below", "click here", "congratulations", "double your", "earn money", "extra income",
  "free gift", "free money", "guaranteed", "increase sales", "limited time", "lowest price", "make money", "no catch", "no cost", "once in a lifetime", "risk-free", "risk free",
  "special promotion", "urgent", "winner", "you have been selected", "you've been selected", "this isn't spam", "not spam", "cheap", "100% satisfied", "earn cash", "work from home"];
const FOREIGN_MERGE = /(\*\|[A-Z0-9_]+\|\*|%%[a-z0-9_]+%%|\[\[?[a-z0-9_]+\]\]?|\$\{[a-z0-9_]+\}|<%=?\s*[a-z0-9_.]+\s*%>)/i;
const PLACEHOLDER = /\{\{\s*([a-zA-Z_][a-zA-Z0-9_]{0,40})\s*\}\}/g;
const STRIPPED = new Set(["script", "form", "iframe", "object", "embed", "video", "audio", "input", "button", "select", "textarea", "frame", "frameset", "applet"]);

/** Popular mail apps, in rough order of use, with names people recognise. */
export const LAB_CLIENTS: { id: EmailClient; name: string; width: number }[] = [
  { id: "apple-mail.ios", name: "Apple Mail on iPhone", width: 390 },
  { id: "gmail.desktop-webmail", name: "Gmail in a browser", width: 680 },
  { id: "gmail.android", name: "Gmail on Android", width: 390 },
  { id: "gmail.ios", name: "Gmail on iPhone", width: 390 },
  { id: "outlook.windows", name: "Outlook for Windows (classic)", width: 680 },
  { id: "outlook.outlook-com", name: "Outlook.com and new Outlook", width: 680 },
  { id: "outlook.ios", name: "Outlook on iPhone", width: 390 },
  { id: "outlook.android", name: "Outlook on Android", width: 390 },
  { id: "outlook.macos", name: "Outlook for Mac", width: 680 },
  { id: "apple-mail.macos", name: "Apple Mail on Mac", width: 680 },
  { id: "yahoo.desktop-webmail", name: "Yahoo Mail in a browser", width: 680 },
  { id: "samsung-email.android", name: "Samsung Email", width: 390 },
  { id: "thunderbird.macos", name: "Thunderbird", width: 680 },
  { id: "protonmail.desktop-webmail", name: "Proton Mail", width: 680 },
];

interface Parsed {
  links: { href: string; text: string }[]; images: { src: string; alt: string | null; width: string | null }[];
  stripped: Map<string, number>; externalCss: number; htmlLang: boolean; layoutTables: number; tables: number; text: string; title: boolean; preheader: boolean;
}

export function parseHtml(html: string): Parsed {
  const out: Parsed = { links: [], images: [], stripped: new Map(), externalCss: 0, htmlLang: false, layoutTables: 0, tables: 0, text: "", title: false, preheader: false };
  let link: { href: string; text: string } | null = null;
  let skip = 0, firstTextSeen = false, hiddenDepth = 0;
  const stack: boolean[] = [];
  const p = new Parser({
    onopentag(name, a) {
      const style = (a.style ?? "").toLowerCase().replace(/\s+/g, "");
      const hidden = /display:none|max-height:0|font-size:0|opacity:0|mso-hide:all/.test(style);
      stack.push(hidden);
      if (hidden) hiddenDepth++;
      if (name === "html" && a.lang) out.htmlLang = true;
      if (name === "title") out.title = true;
      if (name === "style" || name === "script") skip++;
      if (STRIPPED.has(name)) out.stripped.set(name, (out.stripped.get(name) ?? 0) + 1);
      if (name === "link" && /stylesheet/i.test(a.rel ?? "")) out.externalCss++;
      if (name === "table") { out.tables++; if (a.role === "presentation") out.layoutTables++; }
      if (name === "a") link = { href: (a.href ?? "").trim(), text: "" };
      if (name === "img") out.images.push({ src: (a.src ?? "").trim(), alt: a.alt ?? null, width: a.width ?? null });
    },
    ontext(t) {
      if (skip) return;
      if (link) link.text += t;
      const clean = t.replace(/&nbsp;|\s+/g, " ");
      if (clean.trim() && !firstTextSeen) { firstTextSeen = true; if (hiddenDepth > 0) out.preheader = true; }
      out.text += clean;
    },
    onclosetag(name) {
      if (stack.pop()) hiddenDepth--;
      if (name === "style" || name === "script") skip = Math.max(0, skip - 1);
      if (name === "a" && link) { out.links.push({ href: link.href, text: link.text.replace(/\s+/g, " ").trim() }); link = null; }
    },
  }, { decodeEntities: true, lowerCaseTags: true, lowerCaseAttributeNames: true });
  p.write(html);
  p.end();
  out.text = out.text.replace(/\s+/g, " ").trim();
  return out;
}

const hostOf = (u: string) => { try { return new URL(u).hostname.toLowerCase(); } catch { return null; } };
const baseDomain = (h: string) => h.split(".").slice(-2).join(".");

/** Content, link, image and compatibility findings for one draft. Pure: no network, no database. */
export function scanContent(d: { subject: string; html: string; text?: string | null; purpose: "transactional" | "marketing"; vars?: Record<string, string> | null }): Finding[] {
  const f: Finding[] = [];
  const add = (x: Finding) => f.push(x);
  const subj = d.subject.trim();
  const p = parseHtml(d.html);
  const bytes = Buffer.byteLength(d.html, "utf8");

  // Subject line.
  if (!subj) add({ id: "subject_empty", area: "content", level: "danger", message: "The subject is empty.", fix: "Write a short subject that says what the email is about." });
  else {
    if (subj.length > 78) add({ id: "subject_long", area: "content", level: "warn", message: `The subject is ${subj.length} characters; phones show about 40 and desktops about 70.`, fix: "Put the important words first, or shorten it." });
    const words = subj.split(/\s+/).filter((w) => /[A-Z]{3,}/.test(w) && w === w.toUpperCase());
    if (words.length >= 2 || (subj.length > 10 && subj === subj.toUpperCase())) add({ id: "subject_caps", area: "spam", level: "warn", message: "The subject shouts in capital letters, which spam filters and readers both dislike.", fix: "Use normal sentence case." });
    if (/[!?]{2,}|\${2,}/.test(subj)) add({ id: "subject_punctuation", area: "spam", level: "warn", message: "The subject repeats ! ? or $, a common spam signal.", fix: "Use at most one exclamation mark." });
    if (/^\s*(re|fwd?):/i.test(subj)) add({ id: "subject_fake_reply", area: "spam", level: "danger", message: "The subject starts with Re: or Fwd: but this isn't a reply. Receivers treat that as deceptive.", fix: "Remove Re:/Fwd:." });
  }
  const lower = `${subj} ${p.text}`.toLowerCase();
  const spammy = SPAMMY.filter((w) => lower.includes(w));
  if (spammy.length) add({ id: "spam_phrases", area: "spam", level: spammy.length >= 3 ? "warn" : "info", message: `Phrases spam filters weigh: ${spammy.slice(0, 6).map((w) => `“${w}”`).join(", ")}.`, fix: "Say the same thing in plainer words." });

  // Size and parts.
  if (bytes > GMAIL_CLIP) add({ id: "gmail_clip", area: "content", level: "danger", message: `The HTML is ${(bytes / 1024).toFixed(0)} KB. Gmail cuts messages over 102 KB and hides the rest (including the unsubscribe link) behind “View entire message”.`, fix: "Remove unused CSS, comments and repeated inline styles, or move content to a web page." });
  else if (bytes > 80 * 1024) add({ id: "size_near_clip", area: "content", level: "warn", message: `The HTML is ${(bytes / 1024).toFixed(0)} KB, close to Gmail's 102 KB cut-off.`, fix: "Trim it before adding more." });
  else add({ id: "size_ok", area: "content", level: "good", message: `Size ${(bytes / 1024).toFixed(1)} KB, well under Gmail's 102 KB cut-off.` });
  if (!d.text?.trim()) add({ id: "no_text_part", area: "content", level: "info", message: "No plain-text version was given; SampMail will make one from the HTML.", fix: "Write your own text version if layout matters in plain-text mail apps." });
  if (p.text.length < 120 && p.images.length >= 1) add({ id: "image_heavy", area: "spam", level: "warn", message: "The email is mostly images with little text. Filters distrust that, and many apps block images until the reader allows them.", fix: "Put the message in real text, with images as support." });
  if (!p.preheader) add({ id: "no_preheader", area: "content", level: "info", message: "No preview text: inboxes will show the first words of the body beside the subject.", fix: "Add a short hidden preview line at the top of the body." });

  // Merge tags.
  const left = new Set<string>();
  for (const m of `${subj}\n${d.html}`.matchAll(PLACEHOLDER)) if (!d.vars || !(m[1] in d.vars)) left.add(m[1]);
  if (left.size && d.vars) add({ id: "unfilled_vars", area: "content", level: "danger", message: `Placeholders with no value: ${[...left].map((v) => `{{${v}}}`).join(", ")}. Recipients would see them empty.`, fix: "Give a value for each one, or remove it." });
  else if (left.size) add({ id: "vars_used", area: "content", level: "info", message: `Placeholders filled at send time: ${[...left].map((v) => `{{${v}}}`).join(", ")}.` });
  const foreign = FOREIGN_MERGE.exec(`${subj} ${d.html}`);
  if (foreign) add({ id: "foreign_merge_tags", area: "content", level: "warn", message: `“${foreign[0]}” looks like a merge tag from another email tool. SampMail won't fill it in.`, fix: "Use SampMail's {{name}} style." });

  // Elements mail apps remove.
  if (p.stripped.size) add({ id: "stripped_elements", area: "compatibility", level: p.stripped.has("script") || p.stripped.has("form") ? "danger" : "warn",
    message: `Mail apps remove or block: ${[...p.stripped].map(([t, n]) => `<${t}>${n > 1 ? ` ×${n}` : ""}`).join(", ")}. Scripts and forms also raise spam scores.`, fix: "Link to a web page for anything interactive." });
  if (p.externalCss) add({ id: "external_css", area: "compatibility", level: "warn", message: "External stylesheets (<link rel=\"stylesheet\">) are ignored by Gmail, Outlook and most other apps.", fix: "Put styles inline or in a <style> block." });

  // Links.
  const links = p.links.filter((l) => l.href);
  const domains = new Set<string>();
  for (const l of links) {
    if (/^javascript:/i.test(l.href)) { add({ id: "link_javascript", area: "links", level: "danger", message: "A link runs javascript:, which no mail app allows and filters treat as an attack.", fix: "Link to a web page." }); continue; }
    if (/^(mailto|tel|sms):/i.test(l.href) || l.href.startsWith("#") || PLACEHOLDER.test(l.href)) { PLACEHOLDER.lastIndex = 0; continue; }
    const h = hostOf(l.href);
    if (!h) { add({ id: `link_invalid:${l.href}`, area: "links", level: "warn", message: `“${l.href.slice(0, 80)}” isn't a complete web address.`, fix: "Use a full https:// link." }); continue; }
    domains.add(baseDomain(h));
    if (isIP(h.replace(/^\[|\]$/g, ""))) add({ id: `link_ip:${h}`, area: "links", level: "danger", message: `A link points at a bare IP address (${h}). That's a classic phishing sign.`, fix: "Link to a named website on your own domain." });
    if (SHORTENERS.test(h)) add({ id: `link_shortener:${h}`, area: "links", level: "danger", message: `A link uses the shortener ${h}. Spammers hide behind shorteners, so many filters block them outright.`, fix: "Use the full link on your own domain." });
    if (l.href.startsWith("http://")) add({ id: `link_http:${h}`, area: "links", level: "warn", message: `A link to ${h} uses plain http://. Browsers warn about it and it can be changed on the way.`, fix: "Use https://." });
    const shown = /(?:https?:\/\/)?((?:[a-z0-9-]+\.)+[a-z]{2,})(?:[/\s]|$)/i.exec(l.text);
    if (shown && baseDomain(shown[1].toLowerCase()) !== baseDomain(h)) add({ id: `link_mismatch:${h}`, area: "links", level: "danger", message: `Link text shows ${shown[1]} but the link goes to ${h}. Filters and readers see this as phishing.`, fix: "Make the text match where the link goes." });
    if (/^(click here|here|this link|link)$/i.test(l.text)) add({ id: "link_vague_text", area: "accessibility", level: "info", message: `Link text “${l.text}” doesn't say where it goes; screen readers read links on their own.`, fix: "Describe the destination, e.g. “View your invoice”." });
  }
  if (links.length > 40) add({ id: "many_links", area: "spam", level: "warn", message: `${links.length} links. Very link-heavy emails score worse with filters.`, fix: "Keep the links people need." });
  if (domains.size > 6) add({ id: "many_domains", area: "spam", level: "info", message: `Links go to ${domains.size} different sites. Filters judge every one of them.`, fix: "Link mostly to your own domain." });
  const hasUnsub = links.some((l) => /unsubscribe|opt[-\s]?out|unsub|preferences/i.test(`${l.href} ${l.text}`)) || /\{\{\s*unsubscribe_url\s*\}\}/.test(d.html);
  if (d.purpose === "marketing" && !hasUnsub) add({ id: "no_unsubscribe", area: "spam", level: "danger", message: "Bulk mail without an unsubscribe link. Gmail and Yahoo require one-click unsubscribe from bulk senders, and the law requires a way out.", fix: "Add a link to {{unsubscribe_url}} (SampMail fills it in and adds the one-click header)." });
  else if (d.purpose === "marketing") add({ id: "unsubscribe_ok", area: "spam", level: "good", message: "Has an unsubscribe link." });

  // Images.
  const noAlt = p.images.filter((i) => i.alt === null);
  if (noAlt.length) add({ id: "img_no_alt", area: "accessibility", level: "warn", message: `${noAlt.length} image${noAlt.length === 1 ? " has" : "s have"} no alt text. With images off (Outlook's default) or a screen reader, they say nothing.`, fix: "Describe each image in alt; use alt=\"\" for decoration." });
  const dataImgs = p.images.filter((i) => i.src.startsWith("data:"));
  if (dataImgs.length) add({ id: "img_data_uri", area: "images", level: "warn", message: `${dataImgs.length} image${dataImgs.length === 1 ? " is" : "s are"} embedded as data: URIs, which Gmail and Outlook don't show.`, fix: "Host images on https:// and link them." });
  const httpImgs = p.images.filter((i) => i.src.startsWith("http://"));
  if (httpImgs.length) add({ id: "img_http", area: "images", level: "warn", message: `${httpImgs.length} image${httpImgs.length === 1 ? " loads" : "s load"} over plain http://; some apps show a security warning or nothing.`, fix: "Use https:// image links." });
  const noWidth = p.images.filter((i) => !i.width && !i.src.startsWith("data:"));
  if (noWidth.length) add({ id: "img_no_width", area: "compatibility", level: "info", message: `${noWidth.length} image${noWidth.length === 1 ? " has" : "s have"} no width attribute; classic Outlook then shows it at full size.`, fix: "Set width=\"…\" on each image." });

  // Accessibility.
  if (!p.htmlLang) add({ id: "no_lang", area: "accessibility", level: "info", message: "No language set on <html>; screen readers may read it in the wrong voice.", fix: "Use <html lang=\"en\"> (or your language)." });
  if (p.tables > 0 && p.layoutTables < p.tables) add({ id: "layout_tables", area: "accessibility", level: "info", message: `${p.tables - p.layoutTables} table${p.tables - p.layoutTables === 1 ? "" : "s"} without role="presentation"; screen readers announce layout tables as data.`, fix: "Add role=\"presentation\" to layout tables." });
  return f;
}

/** caniemail.com support data for each popular mail app: what it ignores (errors) or supports only in part (warnings). */
export function compatibility(html: string, clients: EmailClient[] = LAB_CLIENTS.map((c) => c.id)) {
  const uniq = <T extends { feature: string }>(xs: T[]) => [...new Map(xs.map((x) => [x.feature, x])).values()];
  const pick = (i: { title: string; notes: string[]; position?: { start: { line: number } } }) => ({ feature: i.title, notes: i.notes.slice(0, 3), line: i.position?.start.line ?? null });
  // One app at a time: the support data has gaps, and the library stops at the first feature an app has no data for.
  return LAB_CLIENTS.filter((c) => clients.includes(c.id)).map((c) => {
    try {
      const r = caniemail({ clients: [c.id], html });
      const e = uniq((r.issues.errors.get(c.id) ?? []).map(pick)), w = uniq((r.issues.warnings.get(c.id) ?? []).map(pick));
      return { client: c.id, name: c.name, width: c.width, status: e.length ? "issues" : w.length ? "partial" : "ok", unsupported: e, partial: w };
    } catch (x) {
      return { client: c.id, name: c.name, width: c.width, status: "unknown", unsupported: [], partial: [], note: `No complete support data for this app (${(x as Error).message}).` };
    }
  });
}

/** Builds the message as it would be sent, for Rspamd. */
async function mime(from: string, subject: string, html: string, text: string) {
  const c = new MailComposer({ from, to: "preflight-check@example.com", subject, html, text, date: new Date() });
  return new Promise<Buffer>((res, rej) => c.compile().build((e: Error | null, m: Buffer) => (e ? rej(e) : res(m))));
}

@Injectable()
export class PreflightService {
  constructor(private db: Db, private access: AccessService, @Inject(CONFIG) private config: Config) {}

  get spamFilter() { return !!this.config.rspamd; }

  async scan(user: AuthUser, orgId: string, b: { subject?: string; html?: string; text?: string; purpose: "transactional" | "marketing"; moduleId?: string; template?: string; vars?: Record<string, string>; checkLinks?: boolean; clients?: EmailClient[] }) {
    await this.access.require(user, orgId, CAN.view);
    let subject = b.subject ?? "", html = b.html ?? "", text = b.text ?? "", fromEmail: string | null = null, domainId: string | null = null;
    if (b.moduleId) {
      const m = await this.db.one("SELECT from_email, from_name, domain_id FROM mail_modules WHERE id = $1 AND org_id = $2", [b.moduleId, orgId]);
      if (!m) throw new NotFoundException({ error: "not_found", message: "Sender not found in this organisation." });
      fromEmail = m.from_email; domainId = m.domain_id;
      if (b.template) {
        const t = await this.db.one("SELECT subject, html, text_body FROM mail_templates WHERE module_id = $1 AND slug = $2", [b.moduleId, b.template]);
        if (!t) throw new NotFoundException({ error: "unknown_template", message: `No template called “${b.template}” for this sender.` });
        if (b.vars) { const r = render(t, b.vars); subject = r.subject; html = r.html; text = r.text; }
        else { subject = t.subject; html = t.html; text = t.text_body; }
      }
    }
    if (!html.trim()) throw new BadRequestException({ error: "invalid_request", message: "Paste the email's HTML, or choose a saved template.", fields: [{ field: "html", problem: "Required." }] });
    // With vars given, placeholders left over are real problems; with template vars filled, none remain.
    const findings = scanContent({ subject, html, text, purpose: b.purpose, vars: b.vars ?? null });
    if (domainId) findings.push(...(await this.senderFindings(domainId, b.purpose)));
    else findings.push({ id: "no_sender", area: "sender", level: "info", message: "Choose a sender to check its domain's SPF, DKIM and DMARC too." });

    let spam: { score: number; required: number; action: string; symbols: { name: string; score: number; description: string }[] } | null = null;
    if (this.config.rspamd) {
      try {
        spam = await this.rspamd(await mime(fromEmail ?? "preflight@example.com", subject, html, text || htmlToText(html)));
        const lvl: Level = spam.action === "no action" ? (spam.score > spam.required / 2 ? "info" : "good") : spam.action === "reject" ? "danger" : "warn";
        findings.push({ id: "rspamd", area: "spam", level: lvl, message: `Spam filter score ${spam.score.toFixed(1)} of ${spam.required.toFixed(1)} (Rspamd would: ${spam.action}).`,
          fix: lvl === "good" ? undefined : `Biggest factors: ${spam.symbols.filter((s) => s.score > 0).slice(0, 4).map((s) => s.description || s.name).join("; ")}.` });
      } catch (e) {
        findings.push({ id: "rspamd_unreachable", area: "spam", level: "info", message: `The spam filter couldn't be reached for a score (${(e as Error).message}). The other checks still ran.` });
      }
    }
    if (b.checkLinks) findings.push(...(await this.checkLinks(parseHtml(html).links.map((l) => l.href))));

    const weight = { good: 0, info: 0, warn: 5, danger: 15 } as const;
    const score = Math.max(0, 100 - findings.reduce((s, x) => s + weight[x.level], 0));
    const order = { danger: 0, warn: 1, info: 2, good: 3 } as const;
    findings.sort((a, z) => order[a.level] - order[z.level]);
    return {
      score, verdict: findings.some((x) => x.level === "danger") ? "fix" : findings.some((x) => x.level === "warn") ? "review" : "ready",
      subject, sizeBytes: Buffer.byteLength(html, "utf8"), findings, spam, spamFilter: !!this.config.rspamd,
      compatibility: compatibility(html, b.clients?.length ? b.clients : undefined), html,
    };
  }

  private async senderFindings(domainId: string, purpose: string): Promise<Finding[]> {
    const d = await this.db.one("SELECT name, verified_at, last_check, last_checked_at FROM domains WHERE id = $1", [domainId]);
    if (!d) return [];
    const out: Finding[] = [];
    if (!d.verified_at) out.push({ id: "domain_unverified", area: "sender", level: "danger", message: `${d.name} hasn't proved ownership, so nothing can be sent from it.`, fix: "Domains → Check DNS now." });
    const checks = (d.last_check ?? []) as { id: string; status: string; message: string }[];
    if (!checks.length) out.push({ id: "domain_unchecked", area: "sender", level: "warn", message: `${d.name}'s DNS hasn't been checked yet.`, fix: "Domains → Check DNS now." });
    for (const id of ["spf", "dkim", "dmarc"]) {
      const c = checks.find((x) => x.id === id);
      if (!c) continue;
      const name = id.toUpperCase();
      if (c.status === "pass") out.push({ id: `sender_${id}`, area: "sender", level: "good", message: `${name} for ${d.name} passes.` });
      else out.push({ id: `sender_${id}`, area: "sender", level: id === "dmarc" && purpose === "transactional" ? "warn" : c.status === "fail" ? "danger" : "warn", message: `${name} for ${d.name}: ${c.message}`, fix: "Domains → see the record to publish." });
    }
    if (purpose === "marketing" && checks.find((x) => x.id === "dmarc")?.status !== "pass") out.push({ id: "bulk_dmarc", area: "sender", level: "danger", message: "Gmail and Yahoo require DMARC from bulk senders; without it campaigns go to spam or are refused.", fix: "Publish the DMARC record under Domains." });
    return out;
  }

  /** Rspamd controller /checkv2: the same scoring the mail servers apply to incoming mail. */
  private async rspamd(raw: Buffer) {
    const r = this.config.rspamd!;
    const res = await fetch(`${r.url}/checkv2`, { method: "POST", body: new Uint8Array(raw), signal: AbortSignal.timeout(10_000),
      headers: { "content-type": "message/rfc822", ...(r.password ? { password: r.password } : {}), ip: "127.0.0.1", from: "preflight@example.com", "deliver-to": "preflight-check@example.com" } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const j = await res.json() as { score: number; required_score: number; action: string; symbols?: Record<string, { name?: string; score: number; description?: string }> };
    const symbols = Object.entries(j.symbols ?? {}).map(([name, s]) => ({ name, score: s.score, description: s.description ?? "" })).sort((a, z) => z.score - a.score);
    return { score: j.score, required: j.required_score, action: j.action, symbols };
  }

  /** Asks each distinct web link (up to 25) for an answer. Private and internal addresses aren't contacted. */
  private async checkLinks(hrefs: string[]): Promise<Finding[]> {
    const urls = [...new Set(hrefs.filter((h) => /^https?:\/\//i.test(h) && !h.includes("{{")))].slice(0, 25);
    const out: Finding[] = [];
    let ok = 0;
    await Promise.all(urls.map(async (u) => {
      const problem = await this.probe(u);
      if (problem) out.push({ id: `link_broken:${u}`, area: "links", level: "danger", message: `${u.slice(0, 100)}: ${problem}`, fix: "Fix or remove the link." });
      else ok++;
    }));
    if (urls.length) out.push({ id: "links_checked", area: "links", level: out.length ? "info" : "good", message: `${ok} of ${urls.length} link${urls.length === 1 ? "" : "s"} answered.` });
    return out;
  }

  private async probe(raw: string, hops = 0): Promise<string | null> {
    let u: URL;
    try { u = new URL(raw); } catch { return "isn't a valid address."; }
    const host = u.hostname.replace(/^\[|\]$/g, "");
    const addrs = isIP(host) ? [host] : (await lookup(host, { all: true }).catch(() => [])).map((a) => a.address);
    if (!addrs.length) return `${host} doesn't exist in DNS.`;
    if (!this.config.allowPrivateWebhooks && addrs.some(isPrivateAddress)) return "points at a private network address; recipients can't open it.";
    try {
      let res = await fetch(u, { method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(6000), headers: { "user-agent": "SampMail-Preflight/1" } });
      if (res.status === 405 || res.status === 501) res = await fetch(u, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(6000), headers: { "user-agent": "SampMail-Preflight/1" } });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        if (!loc) return `redirects (HTTP ${res.status}) without saying where.`;
        if (hops >= 4) return "redirects too many times.";
        return this.probe(new URL(loc, u).toString(), hops + 1);
      }
      return res.status >= 400 ? `answers HTTP ${res.status}.` : null;
    } catch (e) {
      return `didn't answer (${(e as Error).name === "TimeoutError" ? "timed out" : (e as Error).message}).`;
    }
  }
}
