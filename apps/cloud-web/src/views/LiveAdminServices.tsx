"use client";

import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { api, ApiError } from "@/lib/api";
import { useStore } from "@/lib/store";

/** Super Admin → Services: webmail, SampMail's own email and the spam checker, without touching the server's files. */

type Tls = "tls" | "starttls" | "none";
interface Server { host: string; port: number; tls: Tls }
interface Webmail { imap: Server; smtp: Server; sieve: Server | null; maxAttachmentMb: number; master: { user: string; separator: string } | null; appImapHost: string | null; appSmtpHost: string | null; appImapPort: number; appSmtpPort: number; appSmtpTls: "tls" | "starttls" }
interface Sender { org_slug: string; module_slug: string; org_name: string; name: string; from_email: string }
interface Services {
  webmail: Webmail | null; systemMail: { orgSlug: string; moduleSlug: string } | null; modules: Sender[]; passwordResetReady: boolean;
  spamChecker: { url: string; passwordSet: boolean } | null; suggestedHost: string | null; savedHere: string[];
  ownServer: OwnServer | null;
}
interface OwnServer { inUse: boolean; imapHost: string; imapPort: number; smtpHost: string; smtpPort: number; status: { name: string; certificate: "found" | "self-signed"; expires: string } | null }
interface Check { name: string; server: string; ok: boolean; problem: string | null }
const problems = (e: unknown) => { const x = e as ApiError; return x.fields?.length ? x.fields.map((f) => f.problem).join(" ") : x.message ?? "Something went wrong."; };

export function ServicesTab() {
  const [d, setD] = useState<Services | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(async () => { try { setD(await api<Services>("GET", "/platform/services")); } catch (e) { setErr(problems(e)); } }, []);
  useEffect(() => { void load(); }, [load]);
  if (!d) return <div className="mt-4">{err ? <div role="alert" className="tone-danger">{err}</div> : <p className="muted">Loading…</p>}</div>;
  return (
    <div className="grid gap-4 mt-4 lg:grid-cols-2 items-start">
      <WebmailCard d={d} onSaved={setD} />
      <div className="grid gap-4">
        <SystemMailForm d={d} onSaved={setD} />
        <SpamForm d={d} onSaved={setD} />
      </div>
    </div>
  );
}

function Card({ title, on, children }: { title: string; on: boolean; children: ReactNode }) {
  return <section className="glass p-5 grid gap-3 content-start" aria-label={title}><div className="flex gap-2 items-center"><b className="flex-1">{title}</b><span className={`chip ${on ? "tone-ok" : ""}`}>{on ? "On" : "Off"}</span></div>{children}</section>;
}

/** Saves one service and shows what went wrong. */
function useSave(onSaved: (d: Services) => void) {
  const { notify } = useStore();
  const [err, setErr] = useState<string | null>(null); const [busy, setBusy] = useState(false);
  const save = async (path: string, body: object, done: string) => {
    setBusy(true); setErr(null);
    try { onSaved(await api<Services>("PUT", `/platform/services/${path}`, body)); notify(done); return true; } catch (e) { setErr(problems(e)); return false; } finally { setBusy(false); }
  };
  return { save, busy, err, setErr };
}

function ServerFields({ id, label, v, onChange }: { id: string; label: string; v: Server; onChange: (v: Server) => void }) {
  return (
    <fieldset className="border-0 p-0 m-0 grid gap-2 grid-cols-[1fr_90px_150px] items-end">
      <div className="field"><label htmlFor={`${id}-host`}>{label}</label><input id={`${id}-host`} className="input" required value={v.host} onChange={(e) => onChange({ ...v, host: e.target.value })} placeholder="mail.example.com" /></div>
      <div className="field"><label htmlFor={`${id}-port`}>Port</label><input id={`${id}-port`} type="number" min={1} max={65535} required className="input" value={v.port || ""} onChange={(e) => onChange({ ...v, port: Number(e.target.value) })} /></div>
      <div className="field"><label htmlFor={`${id}-tls`}>Encryption</label><select id={`${id}-tls`} className="input" value={v.tls} onChange={(e) => onChange({ ...v, tls: e.target.value as Tls })}><option value="tls">TLS</option><option value="starttls">STARTTLS</option><option value="none">None (tests)</option></select></div>
    </fieldset>
  );
}

/** Where SampMail runs its own mail server, that one needs no settings; another server can still be chosen. */
function WebmailCard({ d, onSaved }: { d: Services; onSaved: (d: Services) => void }) {
  const own = d.ownServer;
  const [other, setOther] = useState(!!own && !own.inUse && !!d.webmail);
  const choose = (o: boolean) => <label className="flex gap-2 items-center text-[14px]"><input type="radio" name="svc-mail-server" checked={other === o} onChange={() => setOther(o)} /> {o ? "Another mail server" : "SampMail's own mail server"}</label>;
  return (
    <Card title="Webmail" on={!!d.webmail}>
      <p className="muted text-[13px] m-0">People read and send mail in the browser, signing in with their mailbox password.</p>
      {own && <fieldset className="border-0 p-0 m-0 grid gap-1"><legend className="text-[13px] muted mb-1">Mailboxes are on</legend>{choose(false)}{choose(true)}</fieldset>}
      {own && !other ? <OwnServerForm d={d} own={own} onSaved={onSaved} /> : <WebmailForm d={d} onSaved={onSaved} />}
    </Card>
  );
}

function CheckList({ checks }: { checks: Check[] }) {
  return <div role="status" className="grid gap-1 text-[14px]">{checks.map((c) => <div key={c.name} className={c.ok ? "tone-ok" : "tone-danger"}>{c.name}, {c.server}: {c.ok ? "answers" : c.problem}</div>)}</div>;
}

function OwnServerForm({ d, own, onSaved }: { d: Services; own: OwnServer; onSaved: (d: Services) => void }) {
  const [checks, setChecks] = useState<Check[] | null>(null);
  const { save, busy, err, setErr } = useSave(onSaved);
  const check = async () => { setChecks(null); try { setChecks(await api<Check[]>("POST", "/platform/services/webmail/check")); } catch (e) { setErr(problems(e)); } };
  const use = async () => { if (await save("webmail/own-server", {}, "Webmail uses SampMail's own mail server.")) await check(); };
  const off = async () => { if (window.confirm("Switch webmail off? People can still use mail apps.") && await save("webmail", { webmail: null }, "Webmail is off.")) setChecks(null); };
  const s = own.status;
  return (
    <div className="grid gap-3 text-[14px]">
      <p className="m-0">Mailboxes made in Email Accounts work here straight away, with the password set there.</p>
      <dl className="m-0 grid gap-1 grid-cols-[auto_1fr] gap-x-4">
        <dt className="muted">Mail apps, incoming (IMAP)</dt><dd className="m-0">{own.imapHost}, port {own.imapPort}, SSL/TLS</dd>
        <dt className="muted">Mail apps, outgoing (SMTP)</dt><dd className="m-0">{own.smtpHost}, port {own.smtpPort}, SSL/TLS</dd>
        <dt className="muted">Certificate</dt>
        <dd className="m-0">{!s ? "The mail server hasn't started yet." : s.certificate === "found" ? <>Valid until {new Date(s.expires).toLocaleDateString()}</>
          : <span className="tone-warn">No certificate for {s.name} was found, so mail apps will show a warning. Set MAIL_CERTS_DIR on the server to the folder where NGINX Proxy Manager keeps its certificates.</span>}</dd>
      </dl>
      {err && <div role="alert" className="tone-danger">{err}</div>}
      {checks && <CheckList checks={checks} />}
      <div className="flex gap-2 flex-wrap">
        {!own.inUse && <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void use()}>{d.webmail ? "Use this server" : "Switch on"}</button>}
        {own.inUse && <><button type="button" className="btn" onClick={() => void check()}>Check the servers</button><button type="button" className="btn" disabled={busy} onClick={() => void off()}>Switch off</button></>}
      </div>
    </div>
  );
}

function WebmailForm({ d, onSaved }: { d: Services; onSaved: (d: Services) => void }) {
  // The own server's addresses aren't a starting point for another one.
  const w = d.ownServer?.inUse ? null : d.webmail, host = d.suggestedHost ?? "";
  const [imap, setImap] = useState<Server>(w?.imap ?? { host, port: 993, tls: "tls" });
  const [smtp, setSmtp] = useState<Server>(w?.smtp ?? { host, port: 465, tls: "tls" });
  const [rules, setRules] = useState(!!w?.sieve); const [sieve, setSieve] = useState<Server>(w?.sieve ?? { host, port: 4190, tls: "starttls" });
  const [mb, setMb] = useState(String(w?.maxAttachmentMb ?? 7));
  const [appImap, setAppImap] = useState(w ? w.appImapHost ?? "" : host); const [appSmtp, setAppSmtp] = useState(w ? w.appSmtpHost ?? "" : host);
  const [appImapPort, setAppImapPort] = useState(w?.appImapPort ?? 993); const [appSmtpPort, setAppSmtpPort] = useState(w?.appSmtpPort ?? 587); const [appSmtpTls, setAppSmtpTls] = useState(w?.appSmtpTls ?? "starttls");
  const [user, setUser] = useState(w?.master?.user ?? ""); const [separator, setSeparator] = useState(w?.master?.separator ?? "*"); const [password, setPassword] = useState("");
  const [checks, setChecks] = useState<Check[] | null>(null);
  const { save, busy, err, setErr } = useSave(onSaved);
  const check = async () => { setChecks(null); try { setChecks(await api<Check[]>("POST", "/platform/services/webmail/check")); } catch (e) { setErr(problems(e)); } };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const webmail = { imap, smtp, sieve: rules ? sieve : null, maxAttachmentMb: Number(mb), appImapHost: appImap.trim() || null, appSmtpHost: appSmtp.trim() || null, appImapPort, appSmtpPort, appSmtpTls, master: user.trim() ? { user, separator, password } : null };
    if (await save("webmail", { webmail }, "Webmail settings saved.")) { setPassword(""); await check(); }
  };
  const off = async () => { if (window.confirm("Switch webmail off? People can still use mail apps.") && await save("webmail", { webmail: null }, "Webmail is off.")) setChecks(null); };
  return (
      <form className="grid gap-3" onSubmit={submit}>
        <ServerFields id="svc-imap" label="Reading mail (IMAP)" v={imap} onChange={setImap} />
        <ServerFields id="svc-smtp" label="Sending mail (SMTP)" v={smtp} onChange={setSmtp} />
        <label className="flex gap-2 items-center text-[14px]"><input type="checkbox" checked={rules} onChange={(e) => setRules(e.target.checked)} /> Mail rules and automatic replies (ManageSieve)</label>
        {rules && <ServerFields id="svc-sieve" label="ManageSieve" v={sieve} onChange={setSieve} />}
        <div className="field"><label htmlFor="svc-mb">Largest attachments in one email (MB)</label><input id="svc-mb" type="number" min={1} max={50} step="any" className="input w-[120px]" value={mb} onChange={(e) => setMb(e.target.value)} required /></div>
        <b className="text-[14px]">Shown for mail apps</b>
        <p className="muted text-[13px] m-0">Email Accounts puts these in the setup files and instructions for Outlook, Apple Mail and others. Use the names and ports people reach from outside.</p>
        <div className="grid gap-2 grid-cols-[1fr_90px]">
          <div className="field"><label htmlFor="svc-app-imap">Incoming server (IMAP, TLS)</label><input id="svc-app-imap" className="input" value={appImap} onChange={(e) => setAppImap(e.target.value)} /></div>
          <div className="field"><label htmlFor="svc-app-imap-port">Port</label><input id="svc-app-imap-port" type="number" min={1} max={65535} required className="input" value={appImapPort || ""} onChange={(e) => setAppImapPort(Number(e.target.value))} /></div>
        </div>
        <div className="grid gap-2 grid-cols-[1fr_90px_120px]">
          <div className="field"><label htmlFor="svc-app-smtp">Outgoing server (SMTP)</label><input id="svc-app-smtp" className="input" value={appSmtp} onChange={(e) => setAppSmtp(e.target.value)} /></div>
          <div className="field"><label htmlFor="svc-app-smtp-port">Port</label><input id="svc-app-smtp-port" type="number" min={1} max={65535} required className="input" value={appSmtpPort || ""} onChange={(e) => { const n = Number(e.target.value); setAppSmtpPort(n); if (n === 465) setAppSmtpTls("tls"); else if (n === 587) setAppSmtpTls("starttls"); }} /></div>
          <div className="field"><label htmlFor="svc-app-smtp-tls">Encryption</label><select id="svc-app-smtp-tls" className="input" value={appSmtpTls} onChange={(e) => setAppSmtpTls(e.target.value as "tls" | "starttls")}><option value="tls">TLS</option><option value="starttls">STARTTLS</option></select></div>
        </div>
        <b className="text-[14px]">Background access (optional)</b>
        <p className="muted text-[13px] m-0">A mail server user that can open any mailbox. Needed for snoozing, mail imports, retention rules and mailbox backups. On Stalwart, the separator is %.</p>
        <div className="grid gap-2 grid-cols-[1fr_90px]">
          <div className="field"><label htmlFor="svc-master">User</label><input id="svc-master" className="input" autoComplete="off" value={user} onChange={(e) => setUser(e.target.value)} /></div>
          <div className="field"><label htmlFor="svc-sep">Separator</label><input id="svc-sep" className="input" maxLength={5} value={separator} onChange={(e) => setSeparator(e.target.value)} /></div>
        </div>
        {user.trim() && <div className="field"><label htmlFor="svc-pass">Password</label><input id="svc-pass" type="password" autoComplete="new-password" className="input" value={password} onChange={(e) => setPassword(e.target.value)} placeholder={w?.master ? "Saved. Leave empty to keep it" : ""} /></div>}
        {err && <div role="alert" className="tone-danger">{err}</div>}
        {checks && <CheckList checks={checks} />}
        <div className="flex gap-2 flex-wrap"><button className="btn btn-primary" disabled={busy}>{w || d.webmail ? "Save" : "Switch on"}</button>{w && <><button type="button" className="btn" onClick={() => void check()}>Check the servers</button><button type="button" className="btn" disabled={busy} onClick={() => void off()}>Switch off</button></>}</div>
      </form>
  );
}

function SystemMailForm({ d, onSaved }: { d: Services; onSaved: (d: Services) => void }) {
  const now = d.systemMail ? `${d.systemMail.orgSlug}/${d.systemMail.moduleSlug}` : "";
  const [v, setV] = useState(now);
  const { save, busy, err } = useSave(onSaved);
  const submit = (e: FormEvent) => { e.preventDefault(); const [orgSlug, moduleSlug] = v.split("/"); void save("system-mail", { systemMail: v ? { orgSlug, moduleSlug } : null }, v ? "SampMail's own email is on." : "SampMail's own email is off."); };
  const known = d.modules.some((m) => `${m.org_slug}/${m.module_slug}` === now);
  return (
    <Card title="SampMail's own email" on={!!d.systemMail}>
      <p className="muted text-[13px] m-0">Password resets and invitations are sent through this sender. When it&apos;s off, people can&apos;t reset a password by email.</p>
      <form className="grid gap-3" onSubmit={submit}>
        <div className="field"><label htmlFor="svc-sender">Sender</label>
          <select id="svc-sender" className="input" value={v} onChange={(e) => setV(e.target.value)}>
            <option value="">None (off)</option>
            {now && !known && <option value={now}>{now} (not found)</option>}
            {d.modules.map((m) => <option key={`${m.org_slug}/${m.module_slug}`} value={`${m.org_slug}/${m.module_slug}`}>{m.org_name}: {m.name} ({m.from_email})</option>)}
          </select>
        </div>
        {!d.modules.length && <p className="text-[13px] m-0">There are no senders yet. Add one under Transactional Emails first.</p>}
        {err && <div role="alert" className="tone-danger">{err}</div>}
        <div><button className="btn btn-primary" disabled={busy || v === now}>Save</button></div>
      </form>
    </Card>
  );
}

function SpamForm({ d, onSaved }: { d: Services; onSaved: (d: Services) => void }) {
  const [url, setUrl] = useState(d.spamChecker?.url ?? ""); const [password, setPassword] = useState("");
  const { save, busy, err } = useSave(onSaved);
  const submit = async (e: FormEvent) => { e.preventDefault(); if (await save("spam-checker", { spamChecker: url.trim() ? { url, password } : null }, url.trim() ? "Spam checker saved." : "Spam checker is off.")) setPassword(""); };
  return (
    <Card title="Spam score for drafts" on={!!d.spamChecker}>
      <p className="muted text-[13px] m-0">An Rspamd server that scores emails before they&apos;re sent. Without it, only the content is checked.</p>
      <form className="grid gap-3" onSubmit={submit}>
        <div className="field"><label htmlFor="svc-spam">Address (empty: off)</label><input id="svc-spam" className="input" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="http://rspamd:11334" /></div>
        {url.trim() && <div className="field"><label htmlFor="svc-spam-pass">Password, if it has one</label><input id="svc-spam-pass" type="password" autoComplete="new-password" className="input" value={password} onChange={(e) => setPassword(e.target.value)} placeholder={d.spamChecker?.passwordSet ? "Saved. Leave empty to keep it" : ""} /></div>}
        {err && <div role="alert" className="tone-danger">{err}</div>}
        <div><button className="btn btn-primary" disabled={busy}>Save</button></div>
      </form>
    </Card>
  );
}
