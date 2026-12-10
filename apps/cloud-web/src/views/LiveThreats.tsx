"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Eye, EyeOff, Fingerprint, Globe, KeyRound, Lock, Paperclip, Plus, RefreshCw, RotateCw, Send, ShieldAlert, ShieldCheck, Trash2, UserX, X } from "lucide-react";
import { useStore } from "@/lib/store";
import { useSession } from "@/lib/session";
import { api, ApiError, can } from "@/lib/api";

type Action = "off" | "warn" | "quarantine";
interface Reason { kind: string; severity: "high" | "medium"; detail: string; file?: string; code?: string }
interface Settings { lookalikeAction: Action; impersonationAction: Action; attachmentAction: Action; vips: { name: string; addresses: string[] }[]; protectedDomains: string[]; trustedSenders: string[]; quarantineDays: number; ownDomains: string[]; releaseAvailable: boolean }
interface Summary { last30Days: Record<string, { total: number; held: number }>; quarantineHeld: number; releaseRequests: number; lookalikeDomains: number }
interface Event { id: string; recipient: string; fromAddress: string; fromName: string | null; subject: string; kinds: string[]; action: "warn" | "quarantine"; score: number; reasons: Reason[]; at: string }
interface Held { id: string; recipient: string; fromAddress: string; subject: string; reasons: Reason[]; size: number; status: string; releaseRequestedAt: string | null; decidedBy: string | null; decidedAt: string | null; expiresAt: string; at: string }
interface Lookalikes { lastRunAt: string | null; checked: number; domains: { domain: string; lookalike: string; technique: string; hasMx: boolean; addresses: string[]; firstSeen: string; dismissed: boolean }[] }
interface Keys { provider: "sampmail" | "vault"; vault: { url: string; key: string; namespace: string | null } | null; lastOkAt: string | null; lastError: string | null; lastErrorAt: string | null; versions: { version: number; provider: string; createdAt: string }[]; protects: { quarantinedMessages: number }; cacheMinutes: number }

const when = (s: string | null) => (s ? new Date(s).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "");
const Err = ({ err }: { err: ApiError | null }) => err ? <div role="alert" className="text-[14px] tone-danger">{err.fields.length ? err.fields.map((f) => f.problem).join(" ") : err.message}</div> : null;
const KIND: Record<string, { label: string; color: string; Icon: typeof Globe }> = {
  lookalike: { label: "Lookalike sender", color: "#FF7185", Icon: Globe },
  spoof: { label: "Forged own domain", color: "#FF7185", Icon: ShieldAlert },
  impersonation: { label: "Impersonation", color: "#E7C58B", Icon: UserX },
  attachment: { label: "Risky attachment", color: "#875CFF", Icon: Paperclip },
};
const TECH: Record<string, string> = { homoglyph: "Letters from another alphabet", lookalike_characters: "Lookalike characters", typo: "One letter off", different_ending: "Different ending", added_word: "Extra word", subdomain_trick: "Subdomain trick" };

/** Threat protection: identity firewall, attachment checks, quarantine, lookalike watch and encryption keys (live mode). */
export function LiveThreats({ tab }: { tab: "overview" | "quarantine" | "rules" | "lookalikes" | "keys" }) {
  const { orgId, org, me } = useSession();
  if (tab === "keys") {
    if (!can(org, "security.manage")) return <section className="glass p-5 mt-4"><p className="m-0 muted">Encryption keys are for owners, admins and security administrators.</p></section>;
    if (!me?.mfaEnabled && me?.signedInWith !== "sso") return <section className="glass p-5 mt-4"><p className="m-0 muted"><Lock size={14} className="inline" /> Turn on two-step sign-in (Settings → Two-step sign-in) before changing encryption keys.</p></section>;
    return <KeysTab orgId={orgId!} />;
  }
  if (!can(org, "threats.manage")) return <section className="glass p-5 mt-4"><p className="m-0 muted">Threat protection is for owners, admins and security administrators.</p></section>;
  if (tab === "overview") return <Overview orgId={orgId!} />;
  if (tab === "quarantine") return <QuarantineTab orgId={orgId!} />;
  if (tab === "rules") return <RulesTab orgId={orgId!} />;
  return <LookalikesTab orgId={orgId!} />;
}

function Reasons({ reasons }: { reasons: Reason[] }) {
  return <ul className="m-0 pl-5 text-[13px] grid gap-0.5">{reasons.map((r, i) => <li key={i}><span className="font-semibold" style={{ color: KIND[r.kind]?.color }}>{KIND[r.kind]?.label ?? r.kind}</span>{r.file ? ` · ${r.file}` : ""}: {r.detail}</li>)}</ul>;
}

function Overview({ orgId }: { orgId: string }) {
  const [s, setS] = useState<Summary | null>(null); const [ev, setEv] = useState<Event[] | null>(null); const [err, setErr] = useState<ApiError | null>(null);
  useEffect(() => {
    Promise.all([api<Summary>("GET", `/orgs/${orgId}/security/threats/summary`), api<Event[]>("GET", `/orgs/${orgId}/security/threats/events?limit=30`)]).then(([a, b]) => { setS(a); setEv(b); }).catch((e) => setErr(e));
  }, [orgId]);
  if (!s || !ev) return <section className="glass p-5 mt-4"><Err err={err} />{!err && <span className="muted" role="status">Loading…</span>}</section>;
  const tiles = [["lookalike", "Lookalike senders"], ["impersonation", "Impersonation"], ["attachment", "Risky attachments"], ["spoof", "Forged own domain"]] as const;
  return (
    <div className="grid gap-4 mt-4">
      <section className="grid grid-cols-2 md:grid-cols-4 gap-3" aria-label="Last 30 days">
        {tiles.map(([k, l]) => { const K = KIND[k]; const v = s.last30Days[k] ?? { total: 0, held: 0 }; return (
          <div key={k} className="glass p-4 grid gap-1" style={{ borderTop: `3px solid ${K.color}` }}>
            <span className="text-[13px] muted flex items-center gap-1"><K.Icon size={14} aria-hidden="true" /> {l}</span>
            <span className="text-[28px] font-extrabold">{v.total}</span><span className="text-[12px] muted">{v.held} held · last 30 days</span>
          </div>); })}
      </section>
      <section className="glass p-4 flex gap-6 flex-wrap text-[14px]">
        <span><b>{s.quarantineHeld}</b> messages held now</span>
        <span style={{ color: s.releaseRequests ? "#E7C58B" : undefined }}><b>{s.releaseRequests}</b> people asking for release</span>
        <span style={{ color: s.lookalikeDomains ? "#FF7185" : undefined }}><b>{s.lookalikeDomains}</b> registered lookalike domains</span>
      </section>
      <section className="glass p-5 grid gap-3" aria-label="Recent detections">
        <h2 className="text-[18px] font-bold m-0">Recent detections</h2>
        {ev.length === 0 && <p className="m-0 muted">Nothing caught yet. Incoming mail is checked as it&rsquo;s delivered to mailboxes.</p>}
        <ul className="list-none m-0 p-0 grid gap-2">{ev.map((e) => (
          <li key={e.id} className="p-3 rounded-[12px] grid gap-1" style={{ background: "var(--surface)", borderLeft: `3px solid ${e.action === "quarantine" ? "#FF7185" : "#E7C58B"}` }}>
            <div className="flex gap-2 flex-wrap items-center"><span className="font-semibold flex-1 min-w-[200px] truncate">{e.subject || "(no subject)"}</span>
              <span className="chip" style={{ color: e.action === "quarantine" ? "#FF7185" : "#E7C58B" }}>{e.action === "quarantine" ? "Held" : "Warned"}</span><span className="text-[12px] muted">{when(e.at)}</span></div>
            <span className="text-[13px] muted">{e.fromName ? `${e.fromName} ` : ""}&lt;{e.fromAddress}&gt; → {e.recipient}</span>
            <Reasons reasons={e.reasons} />
          </li>))}</ul>
      </section>
    </div>
  );
}

function QuarantineTab({ orgId }: { orgId: string }) {
  const { notify } = useStore();
  const [status, setStatus] = useState("held");
  const [items, setItems] = useState<Held[] | null>(null);
  const [preview, setPreview] = useState<Record<string, { headers: string; text: string; attachments: { filename: string; size: number }[] } | "loading">>({});
  const [err, setErr] = useState<ApiError | null>(null);
  const load = useCallback(() => api<Held[]>("GET", `/orgs/${orgId}/security/quarantine?status=${status}`).then(setItems).catch(setErr), [orgId, status]);
  useEffect(() => { setItems(null); void load(); }, [load]);
  const show = async (h: Held) => {
    if (preview[h.id]) { const p = { ...preview }; delete p[h.id]; setPreview(p); return; }
    setPreview({ ...preview, [h.id]: "loading" });
    try { const p = await api<{ headers: string; text: string; attachments: { filename: string; size: number }[] }>("GET", `/orgs/${orgId}/security/quarantine/${h.id}`); setPreview((x) => ({ ...x, [h.id]: p })); }
    catch (e) { setErr(e as ApiError); setPreview((x) => { const y = { ...x }; delete y[h.id]; return y; }); }
  };
  const act = async (h: Held, what: "release" | "delete") => {
    if (what === "release" && !window.confirm(`Put this message into ${h.recipient}'s inbox? Only do this if you're sure it's safe.`)) return;
    try { await api("POST", `/orgs/${orgId}/security/quarantine/${h.id}/${what}`); notify(what === "release" ? `Released to ${h.recipient}.` : "Deleted."); await load(); } catch (e) { setErr(e as ApiError); }
  };
  return (
    <section className="glass p-5 mt-4 grid gap-3" aria-label="Quarantine">
      <div className="flex items-center gap-3 flex-wrap"><h2 className="text-[18px] font-bold m-0 flex-1">Held messages</h2>
        <div className="tabs" role="tablist" aria-label="Show">{[["held", "Held"], ["released", "Released"], ["deleted", "Deleted"], ["all", "All"]].map(([k, l]) => <button key={k} role="tab" className="tab" aria-selected={status === k} onClick={() => setStatus(k)}>{l}</button>)}</div></div>
      <p className="m-0 muted text-[14px]">Held mail is encrypted with your organisation&rsquo;s key and deleted automatically after the keep time in Rules. The person it was for got a notice and can ask for it; their requests are listed first.</p>
      <Err err={err} />
      {items === null ? <span className="muted" role="status">Loading…</span> : items.length === 0 ? <p className="m-0 muted">Nothing here.</p> : (
        <ul className="list-none m-0 p-0 grid gap-2">{items.map((h) => { const p = preview[h.id]; return (
          <li key={h.id} className="p-3 rounded-[12px] grid gap-2" style={{ background: "var(--surface)", border: `1px solid ${h.releaseRequestedAt && h.status === "held" ? "#E7C58B88" : "var(--border)"}` }}>
            <div className="flex gap-2 flex-wrap items-center">
              <span className="font-semibold flex-1 min-w-[200px] truncate">{h.subject || "(no subject)"}</span>
              {h.releaseRequestedAt && h.status === "held" && <span className="chip" style={{ color: "#E7C58B" }}>Release asked {when(h.releaseRequestedAt)}</span>}
              <span className="chip">{h.status}</span>
            </div>
            <span className="text-[13px] muted">From {h.fromAddress} to {h.recipient} · {when(h.at)} · {Math.max(1, Math.round(h.size / 1024))} KB{h.decidedBy ? ` · ${h.status} by ${h.decidedBy}` : ""}</span>
            <Reasons reasons={h.reasons} />
            {h.status === "held" && <div className="flex gap-2 flex-wrap">
              <button className="btn btn-sm" onClick={() => void show(h)} aria-expanded={!!p}>{p ? <EyeOff size={14} /> : <Eye size={14} />} {p ? "Hide" : "Look inside"}</button>
              <button className="btn btn-sm" onClick={() => void act(h, "release")}><Send size={14} /> Release to inbox</button>
              <button className="btn btn-sm" onClick={() => void act(h, "delete")}><Trash2 size={14} /> Delete</button>
            </div>}
            {p === "loading" && <span className="muted text-[13px]" role="status">Opening…</span>}
            {p && p !== "loading" && <div className="grid gap-2">
              <p className="m-0 text-[12px] muted">Shown as plain text: links don&rsquo;t work and attachments aren&rsquo;t opened. Looking inside is recorded in the audit log.</p>
              <details><summary className="text-[13px] cursor-pointer">Headers</summary><pre className="text-[12px] whitespace-pre-wrap break-all m-0 max-h-[240px] overflow-auto">{p.headers}</pre></details>
              <pre className="text-[13px] whitespace-pre-wrap m-0 p-2 rounded-[8px] max-h-[300px] overflow-auto" style={{ background: "var(--surface-2)" }}>{p.text || "(no text)"}</pre>
              {p.attachments.length > 0 && <span className="text-[13px]">Attachments: {p.attachments.map((a) => `${a.filename} (${Math.max(1, Math.round(a.size / 1024))} KB)`).join(", ")}</span>}
            </div>}
          </li>); })}</ul>)}
    </section>
  );
}

const ACTIONS: { v: Action; label: string; color: string }[] = [{ v: "off", label: "Off", color: "#8b93a7" }, { v: "warn", label: "Warn", color: "#E7C58B" }, { v: "quarantine", label: "Hold", color: "#FF7185" }];
function ActionPick({ id, label, hint, value, onChange }: { id: string; label: string; hint: string; value: Action; onChange: (a: Action) => void }) {
  return (
    <div className="flex gap-3 items-center flex-wrap p-3 rounded-[12px]" style={{ background: "var(--surface)" }}>
      <div className="flex-1 min-w-[220px]"><div className="font-semibold text-[14px]" id={id}>{label}</div><div className="text-[12px] muted">{hint}</div></div>
      <div className="flex gap-1" role="radiogroup" aria-labelledby={id}>{ACTIONS.map((a) => (
        <button key={a.v} role="radio" aria-checked={value === a.v} className="btn btn-sm" onClick={() => onChange(a.v)}
          style={value === a.v ? { background: `${a.color}33`, borderColor: a.color, color: a.color, fontWeight: 700 } : undefined}>{a.label}</button>))}</div>
    </div>);
}
const lines = (s: string) => s.split(/[\n,]+/).map((x) => x.trim().toLowerCase()).filter(Boolean);

function RulesTab({ orgId }: { orgId: string }) {
  const { notify } = useStore();
  const [s, setS] = useState<Settings | null>(null);
  const [text, setText] = useState({ protectedDomains: "", trustedSenders: "" });
  const [err, setErr] = useState<ApiError | null>(null); const [busy, setBusy] = useState(false);
  const [t, setT] = useState({ fromName: "", fromAddress: "" }); const [tr, setTr] = useState<{ action: string; reasons: Reason[] } | null>(null);
  const fill = (x: Settings) => { setS(x); setText({ protectedDomains: x.protectedDomains.join("\n"), trustedSenders: x.trustedSenders.join("\n") }); };
  useEffect(() => { api<Settings>("GET", `/orgs/${orgId}/security/threats/settings`).then(fill).catch(setErr); }, [orgId]);
  if (!s) return <section className="glass p-5 mt-4"><Err err={err} />{!err && <span className="muted" role="status">Loading…</span>}</section>;
  const save = async () => {
    setBusy(true); setErr(null);
    try {
      fill(await api<Settings>("PUT", `/orgs/${orgId}/security/threats/settings`, { lookalikeAction: s.lookalikeAction, impersonationAction: s.impersonationAction, attachmentAction: s.attachmentAction, vips: s.vips.filter((v) => v.name.trim()), protectedDomains: lines(text.protectedDomains), trustedSenders: lines(text.trustedSenders), quarantineDays: s.quarantineDays }));
      notify("Threat protection rules saved. They apply to the next message delivered.");
    } catch (e) { setErr(e as ApiError); } finally { setBusy(false); }
  };
  const test = async (e: FormEvent) => { e.preventDefault(); try { setTr(await api("POST", `/orgs/${orgId}/security/threats/check`, t)); } catch (x) { setErr(x as ApiError); } };
  return (
    <div className="grid gap-4 mt-4 max-w-[980px]">
      <section className="glass p-5 grid gap-3" aria-label="What to do">
        <h2 className="text-[18px] font-bold m-0 flex items-center gap-2"><ShieldCheck size={18} /> What to do with risky mail</h2>
        <p className="m-0 muted text-[14px]">&ldquo;Warn&rdquo; delivers it with a red banner and a [Caution] tag in the subject. &ldquo;Hold&rdquo; keeps the strongest cases out of the inbox and sends the person a notice instead; weaker signs still only warn.</p>
        <ActionPick id="a-look" label="Lookalike and forged senders" hint={`Domains imitating ${s.ownDomains.join(", ") || "your domains"} or your partners, and mail claiming to be from your own domain that fails DMARC.`} value={s.lookalikeAction} onChange={(v) => setS({ ...s, lookalikeAction: v })} />
        <ActionPick id="a-imp" label="Impersonation" hint="Outside mail using the name of a colleague or a protected person." value={s.impersonationAction} onChange={(v) => setS({ ...s, impersonationAction: v })} />
        <ActionPick id="a-att" label="Risky attachments" hint="Programs, macros, disk images, PDF scripts, phishing pages, password-protected archives. Checked even from trusted senders." value={s.attachmentAction} onChange={(v) => setS({ ...s, attachmentAction: v })} />
        <div className="field max-w-[260px]"><label htmlFor="q-days">Keep held mail for (days)</label><input id="q-days" className="input" inputMode="numeric" value={s.quarantineDays} onChange={(e) => setS({ ...s, quarantineDays: Number(e.target.value.replace(/\D/g, "")) || 0 })} /></div>
      </section>
      <section className="glass p-5 grid gap-3" aria-label="People and domains">
        <h2 className="text-[18px] font-bold m-0">People and domains to protect</h2>
        <p className="m-0 muted text-[14px]">Everyone with a mailbox here (first and last name) is protected automatically. Add others attackers might pretend to be, such as directors, auditors or a client&rsquo;s CEO, with their real addresses.</p>
        <ul className="list-none m-0 p-0 grid gap-2">{s.vips.map((v, i) => (
          <li key={i} className="grid md:grid-cols-[1fr_2fr_auto] gap-2 items-end">
            <div className="field"><label htmlFor={`vip-n-${i}`}>Name</label><input id={`vip-n-${i}`} className="input" value={v.name} onChange={(e) => setS({ ...s, vips: s.vips.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)) })} /></div>
            <div className="field"><label htmlFor={`vip-a-${i}`}>Their real addresses (comma-separated)</label><input id={`vip-a-${i}`} className="input" value={v.addresses.join(", ")} onChange={(e) => setS({ ...s, vips: s.vips.map((x, j) => (j === i ? { ...x, addresses: lines(e.target.value) } : x)) })} /></div>
            <button className="icon-btn" aria-label={`Remove ${v.name || "this person"}`} onClick={() => setS({ ...s, vips: s.vips.filter((_, j) => j !== i) })}><X size={14} /></button>
          </li>))}</ul>
        <button className="btn btn-sm justify-self-start" onClick={() => setS({ ...s, vips: [...s.vips, { name: "", addresses: [] }] })}><Plus size={14} /> Add a person</button>
        <div className="grid md:grid-cols-2 gap-3">
          <div className="field"><label htmlFor="p-doms">Partner domains to protect like your own (one per line)</label><textarea id="p-doms" className="input min-h-[96px]" placeholder={"yourbank.com\nbiggest-client.com"} value={text.protectedDomains} onChange={(e) => setText({ ...text, protectedDomains: e.target.value })} /></div>
          <div className="field"><label htmlFor="t-snd">Trusted senders: never flagged as lookalikes (addresses or domains)</label><textarea id="t-snd" className="input min-h-[96px]" placeholder={"partner.com\nnewsletter@vendor.com"} value={text.trustedSenders} onChange={(e) => setText({ ...text, trustedSenders: e.target.value })} /></div>
        </div>
        <Err err={err} />
        <button className="btn btn-primary justify-self-start" disabled={busy} onClick={() => void save()}>{busy ? "Saving…" : "Save rules"}</button>
      </section>
      <section className="glass p-5 grid gap-3" aria-label="Try a sender">
        <h2 className="text-[18px] font-bold m-0">Try a sender</h2>
        <p className="m-0 muted text-[14px]">See what would happen to mail from a name and address, using the saved rules.</p>
        <form className="grid md:grid-cols-[1fr_1fr_auto] gap-2 items-end" onSubmit={test}>
          <div className="field"><label htmlFor="t-name">Name shown</label><input id="t-name" className="input" value={t.fromName} onChange={(e) => setT({ ...t, fromName: e.target.value })} placeholder="Kunal Sharma" /></div>
          <div className="field"><label htmlFor="t-addr">Address</label><input id="t-addr" className="input" value={t.fromAddress} onChange={(e) => setT({ ...t, fromAddress: e.target.value })} placeholder="ceo@frequentreserch.com" /></div>
          <button className="btn" type="submit" disabled={!t.fromAddress.includes("@")}>Check</button>
        </form>
        {tr && <div className="p-3 rounded-[12px] grid gap-1" style={{ background: "var(--surface)" }}>
          <b style={{ color: tr.action === "quarantine" ? "#FF7185" : tr.action === "warn" ? "#E7C58B" : "#00CFA6" }}>{tr.action === "quarantine" ? "Would be held" : tr.action === "warn" ? "Would be delivered with a warning" : "Would be delivered normally"}</b>
          {tr.reasons.length > 0 && <Reasons reasons={tr.reasons} />}</div>}
      </section>
    </div>
  );
}

function LookalikesTab({ orgId }: { orgId: string }) {
  const { notify } = useStore();
  const [l, setL] = useState<Lookalikes | null>(null); const [err, setErr] = useState<ApiError | null>(null); const [busy, setBusy] = useState(false);
  const load = useCallback(() => api<Lookalikes>("GET", `/orgs/${orgId}/security/lookalikes`).then(setL).catch(setErr), [orgId]);
  useEffect(() => { void load(); }, [load]);
  const run = async () => { setBusy(true); try { const r = await api<Lookalikes>("POST", `/orgs/${orgId}/security/lookalikes/run`); setL(r); notify(`Checked ${r.checked} possible lookalikes.`); } catch (e) { setErr(e as ApiError); } finally { setBusy(false); } };
  const dismiss = async (d: string, dismissed: boolean) => { try { await api("POST", `/orgs/${orgId}/security/lookalikes/${encodeURIComponent(d)}/dismiss`, { dismissed }); await load(); } catch (e) { setErr(e as ApiError); } };
  return (
    <section className="glass p-5 mt-4 grid gap-3 max-w-[980px]" aria-label="Lookalike domains">
      <div className="flex gap-3 items-center flex-wrap"><h2 className="text-[18px] font-bold m-0 flex-1 flex items-center gap-2"><Fingerprint size={18} /> Lookalike domains registered on the internet</h2>
        <button className="btn btn-sm" onClick={() => void run()} disabled={busy}><RefreshCw size={14} className={busy ? "animate-spin" : ""} /> {busy ? "Checking…" : "Check now"}</button></div>
      <p className="m-0 muted text-[14px]">Every day SampMail works out a few hundred domains an attacker might register to imitate yours (and your partners&rsquo;), and looks them up. Ones that can receive or send mail (MX) are the most urgent: tell your bank and clients, and consider reporting them to the registrar.</p>
      {l?.lastRunAt && <span className="text-[13px] muted">Last checked {when(l.lastRunAt)}: {l.checked} candidates.</span>}
      <Err err={err} />
      {l && l.domains.length === 0 && <p className="m-0 muted">None found{l.lastRunAt ? "" : " yet. The first check runs within a day of verifying a domain, or press Check now"}.</p>}
      {l && l.domains.length > 0 && <ul className="list-none m-0 p-0 grid gap-2">{l.domains.map((d) => (
        <li key={d.lookalike} className="p-3 rounded-[12px] flex gap-3 items-center flex-wrap" style={{ background: "var(--surface)", opacity: d.dismissed ? 0.6 : 1, borderLeft: `3px solid ${d.hasMx ? "#FF7185" : "#E7C58B"}` }}>
          <div className="flex-1 min-w-[220px]"><div className="font-semibold">{d.lookalike}</div><div className="text-[12px] muted">{TECH[d.technique] ?? d.technique} of {d.domain} · first seen {when(d.firstSeen)} · {d.addresses.join(", ")}</div></div>
          {d.hasMx && <span className="chip" style={{ color: "#FF7185" }}>Can handle mail</span>}
          <button className="btn btn-sm" onClick={() => void dismiss(d.lookalike, !d.dismissed)}>{d.dismissed ? "Watch again" : "Dismiss"}</button>
        </li>))}</ul>}
    </section>
  );
}

function KeysTab({ orgId }: { orgId: string }) {
  const { notify } = useStore();
  const [k, setK] = useState<Keys | null>(null);
  const [form, setForm] = useState({ vaultUrl: "", keyName: "", namespace: "", token: "" });
  const [steps, setSteps] = useState<{ step: string; ok: boolean; detail: string }[] | null>(null);
  const [err, setErr] = useState<ApiError | null>(null); const [busy, setBusy] = useState(false); const [newToken, setNewToken] = useState("");
  const load = useCallback(() => api<Keys>("GET", `/orgs/${orgId}/security/keys`).then((x) => { setK(x); if (x.vault) setForm((f) => ({ ...f, vaultUrl: x.vault!.url, keyName: x.vault!.key, namespace: x.vault!.namespace ?? "" })); }).catch(setErr), [orgId]);
  useEffect(() => { void load(); }, [load]);
  const body = () => ({ vaultUrl: form.vaultUrl.trim(), keyName: form.keyName.trim(), namespace: form.namespace.trim() || null, token: form.token.trim() });
  const run = async (fn: () => Promise<void>) => { setBusy(true); setErr(null); try { await fn(); } catch (e) { setErr(e as ApiError); } finally { setBusy(false); } };
  if (!k) return <section className="glass p-5 mt-4"><Err err={err} />{!err && <span className="muted" role="status">Loading…</span>}</section>;
  const held = k.provider === "vault";
  return (
    <div className="grid gap-4 mt-4 max-w-[980px]">
      <section className="glass p-5 grid gap-3" aria-label="Encryption keys">
        <h2 className="text-[18px] font-bold m-0 flex items-center gap-2"><KeyRound size={18} /> Who holds your encryption key</h2>
        <p className="m-0 muted text-[14px]">Held mail (and, as they arrive, backups and confidential messages) is encrypted with your organisation&rsquo;s own data key. That key is only ever stored locked by a master key. Choose who holds the master key.</p>
        <div className="grid md:grid-cols-2 gap-3">
          {([["sampmail", "SampMail holds it", "Simplest. Locked with this server's own key.", "#315CF5"], ["vault", "You hold it", "Your own HashiCorp Vault or OpenBao. Revoke SampMail's token and your data can't be opened, by anyone at SampMail.", "#00CFA6"]] as const).map(([v, l, h, c]) => (
            <div key={v} className="p-4 rounded-[14px] grid gap-1" style={{ background: k.provider === v ? `${c}22` : "var(--surface)", border: `2px solid ${k.provider === v ? c : "var(--border)"}` }}>
              <span className="font-bold flex items-center gap-2" style={{ color: k.provider === v ? c : undefined }}>{k.provider === v && <ShieldCheck size={16} />} {l}</span><span className="text-[13px] muted">{h}</span></div>))}
        </div>
        {held && <div className="text-[14px] grid gap-1">
          <span>Key service: <b>{k.vault!.url}</b>, Transit key <b>{k.vault!.key}</b>{k.vault!.namespace ? `, namespace ${k.vault!.namespace}` : ""}</span>
          {k.lastOkAt && <span className="muted">Last used successfully {when(k.lastOkAt)}. SampMail keeps an unlocked key in memory for at most {k.cacheMinutes} minutes.</span>}
          {k.lastError && (!k.lastOkAt || (k.lastErrorAt ?? "") > k.lastOkAt) && <span className="tone-danger">Can&rsquo;t reach your key right now ({when(k.lastErrorAt)}): {k.lastError}</span>}
        </div>}
        <div className="text-[13px] muted">Key versions: {k.versions.map((v) => `v${v.version} (${v.provider === "vault" ? "your key" : "SampMail"}, ${new Date(v.createdAt).toLocaleDateString()})`).join(" · ") || "none yet (made on first use)"} · protecting {k.protects.quarantinedMessages} held messages</div>
        <div className="flex gap-2 flex-wrap">
          <button className="btn btn-sm" disabled={busy} onClick={() => void run(async () => { const r = await api<Keys & { rotatedTo: number }>("POST", `/orgs/${orgId}/security/keys/rotate`); setK(r); notify(`New data key v${r.rotatedTo}: new data uses it, older data keeps its own.`); })}><RotateCw size={14} /> Start a new key version</button>
          {held && <button className="btn btn-sm" disabled={busy} onClick={() => { if (window.confirm("Move the master key back to SampMail? Your key service must still answer for this.")) void run(async () => { setK(await api<Keys>("PUT", `/orgs/${orgId}/security/keys`, { provider: "sampmail" })); notify("SampMail holds the key again."); }); }}>Let SampMail hold it</button>}
        </div>
        {held && <form className="flex gap-2 items-end flex-wrap" onSubmit={(e) => { e.preventDefault(); void run(async () => { setK(await api<Keys>("PUT", `/orgs/${orgId}/security/keys/token`, { token: newToken.trim() })); setNewToken(""); notify("Token replaced."); }); }}>
          <div className="field flex-1 min-w-[240px]"><label htmlFor="k-newtok">Replace the token (tokens expire)</label><input id="k-newtok" className="input" type="password" autoComplete="off" value={newToken} onChange={(e) => setNewToken(e.target.value)} /></div>
          <button className="btn btn-sm" type="submit" disabled={busy || newToken.trim().length < 8}>Replace token</button></form>}
        <Err err={err} />
      </section>
      <section className="glass p-5 grid gap-3" aria-label={held ? "Change key service" : "Hold your own key"}>
        <h2 className="text-[18px] font-bold m-0">{held ? "Move to another key" : "Hold your own key"}</h2>
        <ol className="m-0 pl-5 text-[14px] muted grid gap-1">
          <li>In your Vault or OpenBao: <code>vault secrets enable transit</code> and <code>vault write -f transit/keys/sampmail</code>.</li>
          <li>Make a policy allowing <code>update</code> on <code>transit/encrypt/sampmail</code>, <code>transit/decrypt/sampmail</code> and <code>transit/rewrap/sampmail</code> (and <code>read</code> on <code>transit/keys/sampmail</code>), and a token with it.</li>
          <li>Make the key service reachable over https from SampMail only. Then test and save below. Existing data moves over without being re-encrypted.</li>
        </ol>
        <div className="grid md:grid-cols-2 gap-3">
          <div className="field"><label htmlFor="k-url">Key service address</label><input id="k-url" className="input" placeholder="https://vault.example.com:8200" value={form.vaultUrl} onChange={(e) => setForm({ ...form, vaultUrl: e.target.value })} /></div>
          <div className="field"><label htmlFor="k-name">Transit key name</label><input id="k-name" className="input" placeholder="sampmail" value={form.keyName} onChange={(e) => setForm({ ...form, keyName: e.target.value })} /></div>
          <div className="field"><label htmlFor="k-ns">Namespace (Vault Enterprise, optional)</label><input id="k-ns" className="input" value={form.namespace} onChange={(e) => setForm({ ...form, namespace: e.target.value })} /></div>
          <div className="field"><label htmlFor="k-tok">Token</label><input id="k-tok" className="input" type="password" autoComplete="off" value={form.token} onChange={(e) => setForm({ ...form, token: e.target.value })} /></div>
        </div>
        {steps && <ul className="list-none m-0 p-0 text-[13px] grid gap-1">{steps.map((s, i) => <li key={i} style={{ color: s.ok ? "#00CFA6" : "#FF7185" }}>{s.ok ? "✓" : "✗"} {s.step}: {s.detail}</li>)}</ul>}
        <div className="flex gap-2 flex-wrap">
          <button className="btn" disabled={busy || !form.vaultUrl || !form.keyName || form.token.length < 8} onClick={() => void run(async () => { setSteps((await api<{ steps: typeof steps }>("POST", `/orgs/${orgId}/security/keys/test`, body())).steps); })}>Test</button>
          <button className="btn btn-primary" disabled={busy || !form.vaultUrl || !form.keyName || form.token.length < 8} onClick={() => void run(async () => { setK(await api<Keys>("PUT", `/orgs/${orgId}/security/keys`, { provider: "vault", vault: body() })); setForm({ ...form, token: "" }); setSteps(null); notify("Your key now protects this organisation's data."); })}><Lock size={14} /> Use my key</button>
        </div>
      </section>
    </div>
  );
}
