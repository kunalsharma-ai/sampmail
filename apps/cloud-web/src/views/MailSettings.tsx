"use client";

import { useEffect, useState, type ReactNode } from "react";
import { HtmlEditor } from "@/components/HtmlEditor";
import { htmlForSending, isBlank, textToHtml } from "@/lib/html-edit";
import { ArrowDown, ArrowLeft, ArrowUp, Plus, Save, Trash2, X } from "lucide-react";
import { ApiError } from "@/lib/api";
import { wm } from "@/lib/webmail";
import { useStore } from "@/lib/store";
import { Toggle } from "@/views/LiveAdmin";
import { Download, KeyRound, UserPlus } from "lucide-react";
import { keep, offline } from "@/lib/offline";
import { usePwa } from "@/lib/pwa";
import { t, msg } from "@/lib/i18n";
import { saveFile } from "@/lib/native";

type Field = "from" | "to" | "subject" | "header" | "size";
type Op = "contains" | "is" | "starts" | "ends" | "over" | "under";
interface Condition { field: Field; header?: string; op: Op; value: string }
type ActionType = "move" | "copy" | "markRead" | "flag" | "forward" | "delete" | "stop";
interface Action { type: ActionType; folder?: string; to?: string; keepCopy?: boolean }
interface Rule { id?: string; name: string; enabled: boolean; match: "all" | "any"; conditions: Condition[]; actions: Action[] }
interface Vacation { enabled: boolean; subject: string; text: string; start: string | null; end: string | null; days: number }
export interface MailPrefs { signature: { text: string; html?: string | null; onNew: boolean; onReplies: boolean }; rules: Rule[]; vacation: Vacation; rulesAvailable: boolean; savedToServerAt: string | null; addresses: string[] }

const FIELDS: { v: Field; label: string }[] = [{ v: "from", label: msg("From") }, { v: "to", label: msg("To or Cc") }, { v: "subject", label: msg("Subject") }, { v: "header", label: msg("Another header") }, { v: "size", label: msg("Size") }];
const OPS: { v: Op; label: string }[] = [{ v: "contains", label: msg("contains") }, { v: "is", label: msg("is exactly") }, { v: "starts", label: msg("starts with") }, { v: "ends", label: msg("ends with") }];
const ACTIONS: { v: ActionType; label: string }[] = [
  { v: "move", label: msg("Move to folder") }, { v: "copy", label: msg("Copy to folder") }, { v: "markRead", label: msg("Mark as read") }, { v: "flag", label: msg("Flag it") },
  { v: "forward", label: msg("Forward to") }, { v: "delete", label: msg("Delete it") }, { v: "stop", label: msg("Stop checking later rules") },
];
const newRule = (): Rule => ({ name: "", enabled: true, match: "all", conditions: [{ field: "from", op: "contains", value: "" }], actions: [{ type: "move", folder: "" }] });

/** Signature, automatic reply and mail rules for the open mailbox. */
import { MailBackup } from "@/views/MailBackup";
import { RecoveryTab } from "@/views/MailboxRecovery";

export type SettingsTab = "signature" | "vacation" | "rules" | "recovery" | "smime" | "pgp" | "import" | "backup" | "device";

export function MailSettings({ address, name, prefs, folders, onChange, onClose, onExpired, initialTab = "signature" }: { initialTab?: SettingsTab; address: string; name: string; prefs: MailPrefs; folders: string[]; onChange: (p: MailPrefs) => void; onClose: () => void; onExpired: () => void }) {
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const tabs = [["signature", msg("Signature")], ["vacation", msg("Automatic reply")], ["rules", msg("Rules")], ["recovery", msg("Recovery email")], ["smime", msg("Security (S/MIME)")], ["pgp", msg("PGP")], ["import", msg("Import mail")], ["backup", msg("Backup")], ["device", msg("This device")]] as const;
  return (
    <div className="glass p-4 mt-4 grid gap-4 max-w-[980px]">
      <div className="flex items-center gap-2 flex-wrap">
        <button className="btn btn-sm" onClick={onClose}><ArrowLeft size={14} /> {t("Back to mail")}</button>
        <h2 className="text-[20px] font-bold m-0 flex-1">{t("Mailbox settings")}</h2>
      </div>
      <div role="tablist" aria-label={t("Settings")} className="flex gap-1 flex-wrap">
        {tabs.map(([k, l]) => <button key={k} role="tab" aria-selected={tab === k} className={`btn btn-sm ${tab === k ? "btn-primary" : ""}`} onClick={() => setTab(k)}>{t(l)}{k === "vacation" && prefs.vacation.enabled ? ` · ${t("on")}` : ""}{k === "rules" && prefs.rules.length ? ` · ${prefs.rules.length}` : ""}</button>)}
      </div>
      {tab === "signature" && <SignatureTab prefs={prefs} onChange={onChange} onExpired={onExpired} />}
      {tab === "recovery" && <RecoveryTab onExpired={onExpired} />}
      {tab === "smime" && <SmimeTab onExpired={onExpired} />}
      {tab === "pgp" && <PgpTab onExpired={onExpired} />}
      {tab === "import" && <ImportTab onExpired={onExpired} />}
      {tab === "device" && <DeviceTab address={address} name={name} />}
      {tab === "backup" && <MailBackup folders={folders} onExpired={onExpired} />}
      {(tab === "vacation" || tab === "rules") && !prefs.rulesAvailable && (
        <p className="muted m-0">{t("Automatic replies and rules aren't switched on for this server yet. The hosting team turns them on by connecting the mail server's rules service (ManageSieve).")}</p>)}
      {tab === "vacation" && prefs.rulesAvailable && <VacationTab prefs={prefs} onChange={onChange} onExpired={onExpired} />}
      {tab === "rules" && prefs.rulesAvailable && <RulesTab prefs={prefs} folders={folders} onChange={onChange} onExpired={onExpired} />}
    </div>
  );
}

function useSave(onExpired: () => void) {
  const { notify } = useStore();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<ApiError | null>(null);
  const run = async <T,>(p: () => Promise<T>, done: string): Promise<T | undefined> => {
    setBusy(true); setErr(null);
    try { const r = await p(); notify(t(done)); return r; }
    catch (e) { const x = e as ApiError; if (x.status === 401) onExpired(); else setErr(x); return undefined; }
    finally { setBusy(false); }
  };
  const field = (k: string) => err?.fields.find((f) => f.field === k)?.problem;
  const Errors = () => err ? <div role="alert" className="text-[14px] tone-danger grid gap-1">{err.fields.length ? err.fields.map((f) => <span key={f.field}>{label(f.field)}: {f.problem}</span>) : err.message}</div> : null;
  return { busy, run, field, Errors };
}
// "rules.0.conditions.1.value" → "Rule 1, condition 2"
const label = (f: string) => f.replace(/^rules\.(\d+)/, (_, n) => `Rule ${Number(n) + 1}`).replace(/\.conditions\.(\d+)/, (_, n) => `, condition ${Number(n) + 1}`).replace(/\.actions\.(\d+)/, (_, n) => `, action ${Number(n) + 1}`).replace(/\.(\w+)$/, (_, k) => ` (${k})`).replace(/^(\w+)$/, (k) => k[0].toUpperCase() + k.slice(1));

function Row({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  return <div className="flex items-center gap-3 flex-wrap"><span className="flex-1 min-w-[200px]">{label}{hint && <span className="block text-[12px] muted">{hint}</span>}</span>{children}</div>;
}

function SignatureTab({ prefs, onChange, onExpired }: { prefs: MailPrefs; onChange: (p: MailPrefs) => void; onExpired: () => void }) {
  const [s, setS] = useState(prefs.signature);
  const [html, setHtml] = useState(() => prefs.signature.html ?? textToHtml(prefs.signature.text));
  const { busy, run, Errors } = useSave(onExpired);
  // Saved as HTML (with your fonts, colours, logo and links); the server keeps a plain-text copy for text-only mail.
  const save = async () => {
    const body = isBlank(html) ? { text: "", html: null } : { text: "", html: htmlForSending(html) };
    const r = await run(() => wm<MailPrefs["signature"]>("PUT", "/settings/signature", { ...body, onNew: s.onNew, onReplies: s.onReplies }), msg("Signature saved."));
    if (r) { setS(r); onChange({ ...prefs, signature: r }); }
  };
  return (
    <div className="grid gap-3">
      <p className="muted m-0 text-[14px]">{t("Added below what you write. Use the ribbon for fonts, colours, a logo or links.")}</p>
      <div className="field"><label htmlFor="sig-text" onClick={() => document.getElementById("sig-text")?.focus()}>{t("Signature")}</label><HtmlEditor id="sig-text" label={t("Signature")} value={html} onChange={setHtml} minHeight={140} compact /></div>
      <Row label={t("Add it to new messages")}><Toggle on={s.onNew} onChange={(v) => setS({ ...s, onNew: v })} label={t("Add the signature to new messages")} /></Row>
      <Row label={t("Add it to replies and forwards")}><Toggle on={s.onReplies} onChange={(v) => setS({ ...s, onReplies: v })} label={t("Add the signature to replies and forwards")} /></Row>
      <Errors />
      <div><button className="btn btn-primary" disabled={busy} onClick={() => void save()}><Save size={14} /> {busy ? t("Saving…") : t("Save signature")}</button></div>
    </div>
  );
}

function VacationTab({ prefs, onChange, onExpired }: { prefs: MailPrefs; onChange: (p: MailPrefs) => void; onExpired: () => void }) {
  const [v, setV] = useState(prefs.vacation);
  const { busy, run, field, Errors } = useSave(onExpired);
  const save = async () => { const r = await run(() => wm<MailPrefs>("PUT", "/settings/vacation", v), v.enabled ? "Automatic reply is on." : "Automatic reply is off."); if (r) { onChange(r); setV(r.vacation); } };
  return (
    <div className="grid gap-3">
      <p className="muted m-0 text-[14px]">{t(v.days === 1 ? "The mail server answers new mail while you're away, once per sender every day. Mailing lists, bulk mail and automatic messages never get a reply. Answers mail sent to {addresses}." : "The mail server answers new mail while you're away, once per sender every {days} days. Mailing lists, bulk mail and automatic messages never get a reply. Answers mail sent to {addresses}.", { days: v.days, addresses: prefs.addresses.join(", ") })}</p>
      <Row label={t("Send an automatic reply")}><Toggle on={v.enabled} onChange={(x) => setV({ ...v, enabled: x })} label={t("Send an automatic reply")} /></Row>
      <div className="grid sm:grid-cols-2 gap-3">
        <div className="field"><label htmlFor="vac-start">{t("First day (optional)")}</label><input id="vac-start" type="date" className="input" value={v.start ?? ""} onChange={(e) => setV({ ...v, start: e.target.value || null })} /></div>
        <div className="field"><label htmlFor="vac-end">{t("Last day (optional)")}</label><input id="vac-end" type="date" className="input" value={v.end ?? ""} onChange={(e) => setV({ ...v, end: e.target.value || null })} />{field("end") && <span className="text-[13px] tone-danger">{field("end")}</span>}</div>
      </div>
      <div className="field"><label htmlFor="vac-subject">{t("Subject")}</label><input id="vac-subject" className="input" value={v.subject} onChange={(e) => setV({ ...v, subject: e.target.value })} /></div>
      <div className="field"><label htmlFor="vac-text">{t("Reply")}</label><textarea id="vac-text" className="input min-h-[140px]" value={v.text} onChange={(e) => setV({ ...v, text: e.target.value })} placeholder={t("I'm away until Monday 15 December and will reply when I'm back. For anything urgent, write to …")} />{field("text") && <span className="text-[13px] tone-danger">{field("text")}</span>}</div>
      <div className="field max-w-[260px]"><label htmlFor="vac-days">{t("Reply to the same person again after")}</label>
        <select id="vac-days" className="input" value={v.days} onChange={(e) => setV({ ...v, days: Number(e.target.value) })}>{[1, 2, 3, 7, 14, 30].map((d) => <option key={d} value={d}>{d === 1 ? t("1 day") : `${d} days`}</option>)}</select></div>
      <Errors />
      <div><button className="btn btn-primary" disabled={busy} onClick={() => void save()}><Save size={14} /> {busy ? t("Saving…") : t("Save automatic reply")}</button></div>
    </div>
  );
}

function RulesTab({ prefs, folders, onChange, onExpired }: { prefs: MailPrefs; folders: string[]; onChange: (p: MailPrefs) => void; onExpired: () => void }) {
  const [rules, setRules] = useState<Rule[]>(prefs.rules);
  const { busy, run, Errors } = useSave(onExpired);
  useEffect(() => setRules(prefs.rules), [prefs.rules]);
  const save = async () => {
    const clean = rules.map((r) => ({ ...r, conditions: r.conditions.map((c) => (c.field === "header" ? c : { field: c.field, op: c.field === "size" ? (c.op === "under" ? "under" : "over") : c.op, value: c.value })),
      actions: r.actions.map((a) => (a.type === "move" || a.type === "copy" ? { type: a.type, folder: a.folder ?? "" } : a.type === "forward" ? { type: a.type, to: a.to ?? "", keepCopy: a.keepCopy ?? true } : { type: a.type })) }));
    const r = await run(() => wm<MailPrefs>("PUT", "/settings/rules", { rules: clean }), msg("Rules saved on the mail server."));
    if (r) onChange(r);
  };
  const set = (i: number, r: Rule) => setRules(rules.map((x, j) => (j === i ? r : x)));
  const moveRule = (i: number, d: -1 | 1) => { const n = [...rules]; [n[i], n[i + d]] = [n[i + d], n[i]]; setRules(n); };
  return (
    <div className="grid gap-3">
      <p className="muted m-0 text-[14px]">{t("The mail server runs these on new mail as it arrives, in this order, even when SampMail isn't open. They also apply to mail read on phones and mail apps.")}</p>
      <datalist id="rule-folders">{folders.map((f) => <option key={f} value={f} />)}</datalist>
      {rules.length === 0 && <p className="m-0">{t("No rules yet.")}</p>}
      {rules.map((r, i) => (
        <fieldset key={r.id ?? `new-${i}`} className="glass p-3 grid gap-2 m-0" style={{ border: "1px solid var(--border)" }}>
          <legend className="sr-only">{t("Rule {n}", { n: i + 1 })}</legend>
          <div className="flex items-center gap-2 flex-wrap">
            <Toggle small on={r.enabled} onChange={(v) => set(i, { ...r, enabled: v })} label={`Rule ${i + 1} on`} />
            <label className="sr-only" htmlFor={`rule-name-${i}`}>{t("Rule name")}</label>
            <input id={`rule-name-${i}`} className="input flex-1 min-w-[180px]" placeholder={t("Name, e.g. Client reports")} value={r.name} onChange={(e) => set(i, { ...r, name: e.target.value })} />
            <button className="icon-btn" disabled={i === 0} onClick={() => moveRule(i, -1)} aria-label={`Move rule ${i + 1} up`}><ArrowUp size={14} /></button>
            <button className="icon-btn" disabled={i === rules.length - 1} onClick={() => moveRule(i, 1)} aria-label={`Move rule ${i + 1} down`}><ArrowDown size={14} /></button>
            <button className="icon-btn" onClick={() => setRules(rules.filter((_, j) => j !== i))} aria-label={`Delete rule ${i + 1}`}><Trash2 size={14} /></button>
          </div>
          <div className="text-[14px] flex items-center gap-2 flex-wrap">{t("When a message arrives and")}
            <select className="input w-auto" aria-label={t("Match")} value={r.match} onChange={(e) => set(i, { ...r, match: e.target.value as Rule["match"] })}><option value="all">{t("all of these are true")}</option><option value="any">{t("any of these is true")}</option></select>
            {r.conditions.length === 0 && <span className="muted">{t("(every message)")}</span>}
          </div>
          {r.conditions.map((c, k) => (
            <div key={k} className="flex gap-2 flex-wrap items-center">
              <select className="input w-auto" aria-label={t("Look at")} value={c.field} onChange={(e) => { const f = e.target.value as Field; set(i, { ...r, conditions: r.conditions.map((x, j) => (j === k ? { field: f, op: f === "size" ? "over" : x.op === "over" || x.op === "under" ? "contains" : x.op, value: f === "size" ? "1024" : x.value, header: f === "header" ? "" : undefined } : x)) }); }}>
                {FIELDS.map((f) => <option key={f.v} value={f.v}>{t(f.label)}</option>)}</select>
              {c.field === "header" && <input className="input w-[150px]" aria-label={t("Header name")} placeholder={"List-Id"} value={c.header ?? ""} onChange={(e) => set(i, { ...r, conditions: r.conditions.map((x, j) => (j === k ? { ...x, header: e.target.value } : x)) })} />}
              <select className="input w-auto" aria-label={t("Test")} value={c.op} onChange={(e) => set(i, { ...r, conditions: r.conditions.map((x, j) => (j === k ? { ...x, op: e.target.value as Op } : x)) })}>
                {(c.field === "size" ? [{ v: "over", label: msg("is over") }, { v: "under", label: msg("is under") }] : OPS).map((o) => <option key={o.v} value={o.v}>{t(o.label)}</option>)}</select>
              <input className="input flex-1 min-w-[160px]" aria-label={t("Value")} inputMode={c.field === "size" ? "numeric" : undefined} value={c.value} placeholder={c.field === "from" ? "@client.example" : c.field === "size" ? "KB" : ""} onChange={(e) => set(i, { ...r, conditions: r.conditions.map((x, j) => (j === k ? { ...x, value: e.target.value } : x)) })} />
              {c.field === "size" && <span className="text-[13px] muted">KB</span>}
              <button className="icon-btn" aria-label={t("Remove condition")} onClick={() => set(i, { ...r, conditions: r.conditions.filter((_, j) => j !== k) })}><X size={14} /></button>
            </div>))}
          <div><button className="btn btn-sm" onClick={() => set(i, { ...r, conditions: [...r.conditions, { field: "subject", op: "contains", value: "" }] })}><Plus size={14} /> {t("Condition")}</button></div>
          <div className="text-[14px]">{t("Then:")}</div>
          {r.actions.map((a, k) => (
            <div key={k} className="flex gap-2 flex-wrap items-center">
              <select className="input w-auto" aria-label={t("Action")} value={a.type} onChange={(e) => set(i, { ...r, actions: r.actions.map((x, j) => (j === k ? { type: e.target.value as ActionType, folder: x.folder, to: x.to, keepCopy: true } : x)) })}>
                {ACTIONS.map((o) => <option key={o.v} value={o.v}>{t(o.label)}</option>)}</select>
              {(a.type === "move" || a.type === "copy") && <input className="input flex-1 min-w-[160px]" list="rule-folders" aria-label={t("Folder")} placeholder={t("Folder (made if it doesn't exist)")} value={a.folder ?? ""} onChange={(e) => set(i, { ...r, actions: r.actions.map((x, j) => (j === k ? { ...x, folder: e.target.value } : x)) })} />}
              {a.type === "forward" && <>
                <input className="input flex-1 min-w-[180px]" type="email" aria-label={t("Forward to")} placeholder="name@example.com" value={a.to ?? ""} onChange={(e) => set(i, { ...r, actions: r.actions.map((x, j) => (j === k ? { ...x, to: e.target.value } : x)) })} />
                <span className="flex items-center gap-2 text-[13px]"><Toggle small on={a.keepCopy ?? true} onChange={(v) => set(i, { ...r, actions: r.actions.map((x, j) => (j === k ? { ...x, keepCopy: v } : x)) })} label={t("Keep a copy here")} /> {t("Keep a copy")}</span></>}
              <button className="icon-btn" aria-label={t("Remove action")} onClick={() => set(i, { ...r, actions: r.actions.filter((_, j) => j !== k) })}><X size={14} /></button>
            </div>))}
          <div><button className="btn btn-sm" onClick={() => set(i, { ...r, actions: [...r.actions, { type: "markRead" }] })}><Plus size={14} /> {t("Action")}</button></div>
        </fieldset>))}
      <Errors />
      <div className="flex gap-2 flex-wrap">
        <button className="btn" onClick={() => setRules([...rules, newRule()])}><Plus size={14} /> {t("New rule")}</button>
        <button className="btn btn-primary" disabled={busy} onClick={() => void save()}><Save size={14} /> {busy ? t("Saving…") : t("Save rules")}</button>
      </div>
      {prefs.savedToServerAt && <span className="text-[12px] faint">{t("Last saved to the mail server {when}.", { when: new Date(prefs.savedToServerAt).toLocaleString() })}</span>}
    </div>
  );
}

interface ImportJob { id: string; host: string; username: string; status: "queued" | "running" | "done" | "failed" | "cancelled"; total: number; copied: number; skipped: number; folders: { source: string; target: string; total: number; copied: number }[]; lastError: string | null; createdAt: string; finishedAt: string | null; leftOut?: string[] }
const PROVIDERS = [
  { k: "gmail", label: "Gmail / Google Workspace", host: "imap.gmail.com", port: 993, tls: "tls", hint: msg("Turn on 2-Step Verification, then make an app password at myaccount.google.com/apppasswords and use it below.") },
  { k: "zoho", label: "Zoho Mail", host: "imap.zoho.in", port: 993, tls: "tls", hint: msg("Turn on IMAP access in Zoho Mail settings. Accounts outside India use imap.zoho.com.") },
  { k: "yahoo", label: "Yahoo Mail", host: "imap.mail.yahoo.com", port: 993, tls: "tls", hint: msg("Yahoo needs an app password from Account security.") },
  { k: "outlook", label: "Outlook.com / Microsoft 365", host: "outlook.office365.com", port: 993, tls: "tls", hint: msg("Microsoft only accepts a password here if your admin still allows IMAP with passwords. If it's refused, ask your admin or move the mail with an IMAP-capable app.") },
  { k: "other", label: msg("Another server (cPanel, GoDaddy, Hostinger…)"), host: "", port: 993, tls: "tls", hint: msg("Use the incoming (IMAP) server your old provider gave you.") },
] as const;
const STATUS: Record<ImportJob["status"], string> = { queued: msg("Waiting to start"), running: msg("Copying"), done: msg("Finished"), failed: msg("Stopped with a problem"), cancelled: msg("Stopped") };

function ImportTab({ onExpired }: { onExpired: () => void }) {
  const { busy, run, field, Errors } = useSave(onExpired);
  const [data, setData] = useState<{ available: boolean; items: ImportJob[] } | null>(null);
  const [prov, setProv] = useState<(typeof PROVIDERS)[number]["k"]>("gmail");
  const [f, setF] = useState({ host: "imap.gmail.com", port: "993", tls: "tls", username: "", password: "" });
  const [leftOut, setLeftOut] = useState<string[]>([]);
  const load = async () => { try { setData(await wm("GET", "/imports")); } catch (e) { if ((e as ApiError).status === 401) onExpired(); } };
  useEffect(() => { void load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const active = data?.items.find((j) => j.status === "queued" || j.status === "running");
  useEffect(() => { if (!active) return; const t = setInterval(() => void load(), 4000); return () => clearInterval(t); }, [active?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const pick = (k: string) => { const p = PROVIDERS.find((x) => x.k === k)!; setProv(p.k); setF({ ...f, host: p.host, port: String(p.port), tls: p.tls }); };
  const start = async (e: React.FormEvent) => {
    e.preventDefault();
    const r = await run(() => wm<ImportJob>("POST", "/imports", { ...f, port: Number(f.port) }), msg("Import started. It carries on even if you close SampMail."));
    if (r) { setLeftOut(r.leftOut ?? []); setF({ ...f, password: "" }); void load(); }
  };
  const stop = (j: ImportJob) => run(() => wm("POST", `/imports/${j.id}/cancel`), msg("Import stopped.")).then(() => load());
  if (!data) return <span className="muted" role="status">{t("Loading…")}</span>;
  if (!data.available) return <p className="muted m-0">{t("Importing isn't switched on for this server yet. The hosting team turns it on by setting up background mailbox access (a Dovecot master user).")}</p>;
  const hint = t(PROVIDERS.find((p) => p.k === prov)!.hint);
  return (
    <div className="grid gap-4">
      <p className="m-0 muted">{t("Copy all your mail from your old provider into this mailbox, with its folders, read and starred marks and dates. Your old mailbox isn't changed. Mail that's already here isn't copied twice, so you can run it again later to bring over anything new.")}</p>
      {!active && <form className="grid gap-3 max-w-[620px]" onSubmit={start} noValidate aria-label={t("Import from another server")}>
        <div className="field"><label htmlFor="imp-prov">{t("Moving from")}</label>
          <select id="imp-prov" className="input" value={prov} onChange={(e) => pick(e.target.value)}>{PROVIDERS.map((p) => <option key={p.k} value={p.k}>{t(p.label)}</option>)}</select>
          <span className="text-[12px] muted">{hint}</span></div>
        <div className="grid gap-3 sm:grid-cols-[1fr_110px_160px]">
          <div className="field"><label htmlFor="imp-host">{t("IMAP server")}</label><input id="imp-host" className="input" value={f.host} placeholder="mail.example.com" onChange={(e) => setF({ ...f, host: e.target.value })} aria-invalid={!!field("host")} />{field("host") && <span className="text-[12px] tone-danger">{field("host")}</span>}</div>
          <div className="field"><label htmlFor="imp-port">{t("Port")}</label><input id="imp-port" className="input" inputMode="numeric" value={f.port} onChange={(e) => setF({ ...f, port: e.target.value })} /></div>
          <div className="field"><label htmlFor="imp-tls">{t("Security")}</label><select id="imp-tls" className="input" value={f.tls} onChange={(e) => setF({ ...f, tls: e.target.value })}><option value="tls">{"SSL/TLS"}</option><option value="starttls">{"STARTTLS"}</option></select></div>
        </div>
        <div className="field"><label htmlFor="imp-user">{t("Username on the old server")}</label><input id="imp-user" className="input" autoComplete="off" value={f.username} placeholder={t("usually your full old email address")} onChange={(e) => setF({ ...f, username: e.target.value })} /></div>
        <div className="field"><label htmlFor="imp-pass">{t("Password or app password")}</label><input id="imp-pass" className="input" type="password" autoComplete="new-password" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} aria-invalid={!!field("password")} />{field("password") && <span className="text-[12px] tone-danger">{field("password")}</span>}
          <span className="text-[12px] muted">{t("Kept encrypted only while the import runs, then deleted.")}</span></div>
        <Errors />
        <button className="btn btn-primary justify-self-start" type="submit" disabled={busy || !f.host.trim() || !f.username.trim() || !f.password}>{busy ? t("Checking the old server…") : t("Start import")}</button>
      </form>}
      {leftOut.length > 0 && <p className="m-0 text-[13px] muted">{t("Not copied: {folders} (trash, junk and Gmail's All Mail / Starred / Important views, which repeat mail from other folders).", { folders: leftOut.join(", ") })}</p>}
      {data.items.length > 0 && <ul className="list-none m-0 p-0 grid gap-3" aria-label={t("Imports")}>{data.items.map((j) => {
        const pct = j.total ? Math.min(100, Math.round(((j.copied + j.skipped) / j.total) * 100)) : j.status === "done" ? 100 : 0;
        const tone = j.status === "done" ? "#00CFA6" : j.status === "failed" ? "#FF7185" : j.status === "cancelled" ? "#8a94b8" : "#00CFE8";
        return (
          <li key={j.id} className="rounded-xl p-3 grid gap-2" style={{ border: `1px solid ${tone}55`, background: `${tone}12` }}>
            <div className="flex items-center gap-2 flex-wrap">
              <strong className="flex-1 min-w-[200px] truncate">{j.username} · {j.host}</strong>
              <span className="chip" style={{ color: tone }}>{t(STATUS[j.status])}</span>
              {active?.id === j.id && <button className="btn btn-sm" onClick={() => void stop(j)}>{t("Stop")}</button>}
            </div>
            <div className="h-2 rounded-full overflow-hidden" style={{ background: "var(--surface-2)" }} role="progressbar" aria-label={`Import from ${j.host}`} aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}><div className="h-full" style={{ width: `${pct}%`, background: `linear-gradient(90deg, #315CF5, ${tone})` }} /></div>
            <span className="text-[13px] muted">{j.copied.toLocaleString()} copied{j.skipped ? `, ${j.skipped.toLocaleString()} already here or too large` : ""} of {j.total.toLocaleString()}{j.finishedAt ? ` · ${new Date(j.finishedAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}` : ""}</span>
            {j.lastError && <span className={`text-[13px] ${j.status === "failed" ? "tone-danger" : "muted"}`}>{j.status === "failed" ? j.lastError : `Retrying: ${j.lastError}`}</span>}
            {j.folders.length > 0 && <details><summary className="cursor-pointer text-[13px]">{t("Folders")}</summary><ul className="text-[13px] muted m-0 mt-1 pl-4">{j.folders.map((x) => <li key={x.source}>{x.source}{x.target !== x.source ? ` → ${x.target}` : ""}: {x.copied}/{x.total}</li>)}</ul></details>}
          </li>);
      })}</ul>}
    </div>
  );
}

function DeviceTab({ address, name }: { address: string; name: string }) {
  const { notify } = useStore();
  const pwa = usePwa();
  const [on, setOn] = useState(() => offline.enabled(address));
  const [count, setCount] = useState<number | null>(null);
  useEffect(() => { void offline.count(address).then(setCount); }, [address, on]);
  const toggle = async (v: boolean) => {
    await offline.set(address, v); setOn(v);
    if (v) await keep("/me", { address, name });
    notify(v ? "Mail you open from now on is kept on this device for reading offline." : "Mail kept on this device was deleted.");
  };
  return (
    <div className="grid gap-4 max-w-[760px]">
      <div className="flex gap-3 items-start p-3 rounded-[12px]" style={{ background: "var(--surface)" }}>
        <div className="flex-1">
          <div className="font-semibold">{t("Keep mail on this device for reading offline")}</div>
          <div className="text-[13px] muted">{t("Folders, message lists and messages you open, plus contacts, calendar, tasks and notes, are kept in this browser so you can still read them when the connection drops. Attachments aren’t kept. Closing the mailbox or signing out deletes it all. Don’t turn this on on a shared or public computer.")}</div>
          {on && count !== null && <div className="text-[13px] mt-1" style={{ color: "#00CFA6" }}>{t(count === 1 ? "1 item kept on this device." : "{count} items kept on this device.", { count })}</div>}
        </div>
        <Toggle on={on} label={t("Keep mail on this device")} onChange={(v) => void toggle(v)} />
      </div>
      <div className="flex gap-3 items-center flex-wrap p-3 rounded-[12px]" style={{ background: "var(--surface)" }}>
        <div className="flex-1 min-w-[220px]">
          <div className="font-semibold">{t("Install SampMail as an app")}</div>
          <div className="text-[13px] muted">{pwa.installed ? t("SampMail is installed on this device.") : pwa.canInstall ? t("Opens in its own window, from your dock, Start menu or home screen, and loads without a connection.") : t("In Chrome or Edge, use Install in the address bar. On an iPhone or iPad, tap Share, then Add to Home Screen.")}</div>
        </div>
        {pwa.canInstall && !pwa.installed && <button className="btn btn-primary" onClick={() => void pwa.install()}>{t("Install")}</button>}
      </div>
    </div>
  );
}

interface SmimeStatus { certificate: { subject: string; issuer: string; validFrom: string; validTo: string; fingerprint: string; trusted: boolean } | null; signByDefault: boolean; encryptByDefault: boolean; knownPeople: number }

function SmimeTab({ onExpired }: { onExpired: () => void }) {
  const { busy, run, field, Errors } = useSave(onExpired);
  const [st, setSt] = useState<SmimeStatus | null>(null);
  const [file, setFile] = useState<{ name: string; b64: string } | null>(null);
  const [pass, setPass] = useState("");
  useEffect(() => { wm<SmimeStatus>("GET", "/smime").then(setSt).catch((e) => { if ((e as ApiError).status === 401) onExpired(); }); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const pick = async (f: File | undefined) => {
    if (!f) return;
    const buf = new Uint8Array(await f.arrayBuffer());
    let bin = ""; for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
    setFile({ name: f.name, b64: btoa(bin) });
  };
  const install = async (e: React.FormEvent) => {
    e.preventDefault(); if (!file) return;
    const r = await run(() => wm<SmimeStatus>("POST", "/smime", { file: file.b64, passphrase: pass }), msg("Certificate added. Your mail will be signed."));
    if (r) { setSt(r); setFile(null); setPass(""); }
  };
  const prefs = async (p: { signByDefault: boolean; encryptByDefault: boolean }) => { const r = await run(() => wm<SmimeStatus>("PUT", "/smime/prefs", p), msg("Saved.")); if (r) setSt(r); };
  const remove = async () => { if (!window.confirm(t("Remove your certificate? Encrypted mail you received can't be opened here without it."))) return; const r = await run(() => wm<SmimeStatus>("DELETE", "/smime"), msg("Certificate removed.")); if (r) setSt(r); };
  if (!st) return <span className="muted" role="status">{t("Loading…")}</span>;
  const c = st.certificate;
  return (
    <div className="grid gap-4 max-w-[760px]">
      <p className="m-0 muted">{t("S/MIME signs your mail so people can tell it really came from you and wasn’t changed, and encrypts it so only the people it’s for can read it. You need a certificate for your address from a certificate authority (or your company’s own). Your private key is stored locked with your mailbox password: if that password changes, add the certificate again.")}</p>
      {c ? (
        <div className="rounded-[12px] p-3 grid gap-2" style={{ background: "rgba(0,207,166,0.08)", border: "1px solid rgba(0,207,166,0.4)" }}>
          <div className="flex items-center gap-2 flex-wrap"><strong className="flex-1">{t("Your certificate")}</strong><span className="chip" style={{ color: c.trusted ? "#00CFA6" : "#E7C58B" }}>{c.trusted ? t("From a known authority") : t("Authority not in the public list")}</span></div>
          <div className="text-[13px] grid gap-0.5"><span><span className="muted">{t("For")}{" "}</span>{c.subject}</span><span><span className="muted">{t("Issued by")}{" "}</span>{c.issuer}</span><span><span className="muted">{t("Valid until")}{" "}</span>{new Date(c.validTo).toLocaleDateString([], { dateStyle: "medium" })}</span></div>
          <Row label={t("Sign every message by default")}><Toggle on={st.signByDefault} label={t("Sign every message by default")} onChange={(v) => void prefs({ signByDefault: v, encryptByDefault: st.encryptByDefault })} /></Row>
          <Row label={t("Encrypt by default")} hint={t("Only works for people who have sent you signed mail; you can switch it off per message.")}><Toggle on={st.encryptByDefault} label={t("Encrypt by default")} onChange={(v) => void prefs({ signByDefault: st.signByDefault, encryptByDefault: v })} /></Row>
          <span className="text-[13px] muted">{t(st.knownPeople === 1 ? "1 person has sent you signed mail, so you can encrypt to them." : "{count} people have sent you signed mail, so you can encrypt to them.", { count: st.knownPeople })}</span>
          <button className="btn btn-sm justify-self-start" onClick={() => void remove()} disabled={busy}><Trash2 size={14} /> {t("Remove certificate")}</button>
        </div>
      ) : <p className="m-0">{t("No certificate yet.")}</p>}
      <form className="grid gap-3" onSubmit={install} aria-label={t("Add a certificate")} noValidate>
        <div className="field"><label htmlFor="sm-file">{c ? t("Replace with another certificate") : t("Certificate file (.p12 or .pfx)")}</label>
          <input id="sm-file" type="file" accept=".p12,.pfx,application/x-pkcs12" className="input" onChange={(e) => void pick(e.target.files?.[0])} />
          {field("file") && <span className="text-[12px] tone-danger">{field("file")}</span>}</div>
        <div className="field"><label htmlFor="sm-pass">{t("The file’s password")}</label><input id="sm-pass" type="password" className="input" autoComplete="off" value={pass} onChange={(e) => setPass(e.target.value)} />{field("passphrase") && <span className="text-[12px] tone-danger">{field("passphrase")}</span>}</div>
        <Errors />
        <button className="btn btn-primary justify-self-start" type="submit" disabled={busy || !file}>{busy ? t("Checking…") : t("Add certificate")}</button>
      </form>
    </div>
  );
}

interface PgpStatus {
  key: { fingerprint: string; userIds: string[]; created: string; expires: string | null; algorithm: string } | null;
  signByDefault: boolean; encryptByDefault: boolean; autocrypt: boolean;
  people: { address: string; fingerprint: string; source: "autocrypt" | "manual"; seenAt: string }[];
}
const groups = (fp: string) => fp.replace(/(.{4})/g, "$1 ").trim();

/** PGP: the person's own key (made here or brought), how it's used by default, and other people's public keys. */
function PgpTab({ onExpired }: { onExpired: () => void }) {
  const { busy, run, field, Errors } = useSave(onExpired);
  const [st, setSt] = useState<PgpStatus | null>(null);
  const [own, setOwn] = useState({ key: "", passphrase: "" });
  const [bring, setBring] = useState(false);
  const [peer, setPeer] = useState("");
  useEffect(() => { wm<PgpStatus>("GET", "/pgp").then(setSt).catch((e) => { if ((e as ApiError).status === 401) onExpired(); }); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const done = (r: PgpStatus | undefined) => { if (r) setSt(r); return r; };
  const prefs = (p: Partial<Pick<PgpStatus, "signByDefault" | "encryptByDefault" | "autocrypt">>) => st && run(() => wm<PgpStatus>("PUT", "/pgp/prefs", { signByDefault: st.signByDefault, encryptByDefault: st.encryptByDefault, autocrypt: st.autocrypt, ...p }), msg("Saved.")).then(done);
  const download = async () => {
    const r = await run(() => wm<Blob>("GET", "/pgp/public-key", undefined, true), msg("Public key downloaded."));
    if (!r) return;
    await saveFile(r, "public-key.asc");
  };
  if (!st) return <span className="muted" role="status">{t("Loading…")}</span>;
  const k = st.key;
  return (
    <div className="grid gap-4 max-w-[760px]">
      <p className="m-0 muted">{t("PGP signs and encrypts mail with a key instead of a certificate. It works with Thunderbird, GnuPG, Proton Mail, Mailvelope and other PGP apps. Your private key is stored locked with your mailbox password: if that password changes, add the key again.")}</p>
      {k ? (
        <div className="rounded-[12px] p-3 grid gap-2" style={{ background: "rgba(135,92,255,0.08)", border: "1px solid rgba(135,92,255,0.4)" }}>
          <div className="flex items-center gap-2 flex-wrap"><KeyRound size={16} style={{ color: "#875CFF" }} /><strong className="flex-1">{t("Your PGP key")}</strong><span className="chip">{k.algorithm}</span></div>
          <div className="text-[13px] grid gap-0.5">
            <span><span className="muted">{t("Fingerprint")} </span><code className="break-all">{groups(k.fingerprint)}</code></span>
            <span><span className="muted">{t("For")} </span>{k.userIds.join(", ")}</span>
            <span><span className="muted">{t("Made")} </span>{new Date(k.created).toLocaleDateString([], { dateStyle: "medium" })}{k.expires ? ` · ${t("Expires")} ${new Date(k.expires).toLocaleDateString([], { dateStyle: "medium" })}` : ""}</span>
          </div>
          <Row label={t("Sign every message by default")}><Toggle on={st.signByDefault} label={t("Sign every message by default")} onChange={(v) => void prefs({ signByDefault: v })} /></Row>
          <Row label={t("Encrypt by default")} hint={t("Only for people whose public key SampMail has; you can switch it off per message.")}><Toggle on={st.encryptByDefault} label={t("Encrypt by default")} onChange={(v) => void prefs({ encryptByDefault: v })} /></Row>
          <Row label={t("Share my public key in mail I send (Autocrypt)")} hint={t("Lets people who use PGP mail apps encrypt their replies to you without swapping keys first.")}><Toggle on={st.autocrypt} label={t("Share my public key in mail I send (Autocrypt)")} onChange={(v) => void prefs({ autocrypt: v })} /></Row>
          <div className="flex gap-2 flex-wrap">
            <button className="btn btn-sm" onClick={() => void download()} disabled={busy}><Download size={14} /> {t("Download public key")}</button>
            <button className="btn btn-sm" onClick={() => { if (window.confirm(t("Remove your PGP key? Mail encrypted to it can't be opened here without it."))) void run(() => wm<PgpStatus>("DELETE", "/pgp"), msg("PGP key removed.")).then(done); }} disabled={busy}><Trash2 size={14} /> {t("Remove key")}</button>
          </div>
        </div>
      ) : (
        <div className="grid gap-2">
          <p className="m-0">{t("No PGP key yet.")}</p>
          <div className="flex gap-2 flex-wrap">
            <button className="btn btn-primary" onClick={() => void run(() => wm<PgpStatus>("POST", "/pgp/generate"), msg("PGP key made.")).then(done)} disabled={busy}><KeyRound size={14} /> {busy ? t("Making your key…") : t("Make a key for me")}</button>
            <button className="btn" onClick={() => setBring(!bring)} aria-expanded={bring}>{t("Bring my own key")}</button>
          </div>
        </div>
      )}
      {(bring || k) && (
        <form className="grid gap-3" aria-label={t("Bring my own key")} noValidate onSubmit={(e) => { e.preventDefault(); void run(() => wm<PgpStatus>("POST", "/pgp/import", own), msg("PGP key added.")).then((r) => { if (done(r)) { setOwn({ key: "", passphrase: "" }); setBring(false); } }); }}>
          <div className="field"><label htmlFor="pgp-own">{k ? t("Replace with another private key") : t("Your private key (armored)")}</label>
            <textarea id="pgp-own" className="input min-h-[110px] font-mono text-[12px]" placeholder="-----BEGIN PGP PRIVATE KEY BLOCK-----" value={own.key} onChange={(e) => setOwn({ ...own, key: e.target.value })} />
            {field("key") && <span className="text-[12px] tone-danger">{field("key")}</span>}</div>
          <div className="field"><label htmlFor="pgp-pass">{t("The key’s passphrase (if it has one)")}</label><input id="pgp-pass" type="password" className="input" autoComplete="off" value={own.passphrase} onChange={(e) => setOwn({ ...own, passphrase: e.target.value })} />{field("passphrase") && <span className="text-[12px] tone-danger">{field("passphrase")}</span>}</div>
          <button className="btn justify-self-start" type="submit" disabled={busy || own.key.trim().length < 50}><Save size={14} /> {t("Add key")}</button>
        </form>
      )}
      <Errors />
      <section className="grid gap-2" aria-label={t("Other people's keys")}>
        <h3 className="text-[17px] font-bold m-0">{t("Other people's keys")}</h3>
        <p className="m-0 text-[13px] muted">{t("Keys arrive by themselves when someone writes to you from a mail app that uses Autocrypt. You can also paste a key someone sent you.")}</p>
        {st.people.length === 0 ? <p className="m-0 text-[14px]">{t("No keys yet.")}</p> : (
          <ul className="list-none m-0 p-0 grid gap-1">
            {st.people.map((p) => (
              <li key={p.address} className="flex items-center gap-2 flex-wrap text-[14px] glass px-3 py-2">
                <span className="flex-1 min-w-[180px]"><b>{p.address}</b><span className="block text-[11px] muted font-mono">{groups(p.fingerprint)}</span></span>
                <span className="chip">{p.source === "autocrypt" ? t("From their mail") : t("Added by you")}</span>
                <button className="icon-btn" aria-label={t("Remove key for {address}", { address: p.address })} onClick={() => void run(() => wm<PgpStatus>("DELETE", `/pgp/people/${encodeURIComponent(p.address)}`), msg("Key removed.")).then(done)}><X size={14} /></button>
              </li>))}
          </ul>)}
        <form className="grid gap-2" noValidate onSubmit={(e) => { e.preventDefault(); void run(() => wm<PgpStatus>("POST", "/pgp/people", { key: peer }), msg("Key added.")).then((r) => { if (done(r)) setPeer(""); }); }}>
          <label htmlFor="pgp-peer" className="text-[14px]">{t("Paste someone's public key")}</label>
          <textarea id="pgp-peer" className="input min-h-[90px] font-mono text-[12px]" placeholder="-----BEGIN PGP PUBLIC KEY BLOCK-----" value={peer} onChange={(e) => setPeer(e.target.value)} />
          <button className="btn btn-sm justify-self-start" type="submit" disabled={busy || peer.trim().length < 50}><UserPlus size={14} /> {t("Add their key")}</button>
        </form>
      </section>
    </div>
  );
}
