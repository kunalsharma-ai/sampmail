"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { CircleAlert, Copy, FlaskConical, MessageSquare, Pause, Play, Plus, RefreshCw, Send, Star, Trash2, Wallet } from "lucide-react";
import { api, ApiError, can } from "@/lib/api";
import { useSession } from "@/lib/session";
import { useStore } from "@/lib/store";

interface Channel {
  id: string; kind: "sms" | "whatsapp"; provider: "standin" | "whatsapp_cloud" | "http_sms"; providerLabel: string; name: string; isDefault: boolean; paused: boolean; standin: boolean;
  config: Record<string, string | null>; statusUrl: string | null; whatsappWebhook: { url: string; verifyToken: string | null; signed: boolean } | null;
  last30: { total: number; sent: number; delivered: number; failed: number; captured: number; waiting: number } | null;
}
interface Msg { id: string; channel: string; kind: string; to_phone: string; preview: string; is_template: boolean; status: string; error: string | null; cost_minor: number; currency: string | null; source: string; created_at: string }
interface WalletView {
  currency: string; balance: number; lowBalance: number; monthlyCap: number | null; thisMonth: { channel: string | null; spent: number; messages: number }[];
  prices: { kind: string; price: number; confirmed: boolean }[]; ledger: { id: string; kind: string; amount: number; description: string; channel: string | null; at: string; by: string | null }[];
  pending: { invoiceId: string; number: string; amount: number; total: number; at: string }[]; limits: { min: number; max: number };
}

const fmt = (minor: number, cur: string) => (cur === "USD" ? `US$${(minor / 100).toFixed(2)}` : `₹${(minor / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const STATUS: Record<string, string> = { queued: "tone-info", sending: "tone-info", sent: "tone-ok", delivered: "tone-ok", read: "tone-ok", failed: "tone-danger", captured: "tone-warn" };
const KIND = { sms: { label: "SMS", c: ["#315CF5", "#00CFE8"] }, whatsapp: { label: "WhatsApp", c: ["#00CFA6", "#315CF5"] } } as const;
const SMS_TEMPLATE = '{"sender":"{{sender}}","mobile":"{{to_digits}}","message":"{{text}}","template_id":"{{dlt}}"}';

function copy(v: string, notify: (m: string) => void) { void navigator.clipboard?.writeText(v); notify("Copied."); }

function AddChannel({ orgId, onAdded }: { orgId: string; onAdded: () => void }) {
  const { notify } = useStore();
  const [provider, setProvider] = useState<Channel["provider"]>("whatsapp_cloud");
  const [kind, setKind] = useState<"sms" | "whatsapp">("sms");
  const [f, setF] = useState<Record<string, string>>({ bodyTemplate: SMS_TEMPLATE, idPath: "data.request_id" });
  const [err, setErr] = useState<string | null>(null); const [busy, setBusy] = useState(false);
  const set = (k: string) => (e: { target: { value: string } }) => setF((x) => ({ ...x, [k]: e.target.value }));
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setErr(null);
    const body = provider === "standin" ? { provider, kind, name: f.name }
      : provider === "whatsapp_cloud" ? { provider, name: f.name, phoneNumberId: f.phoneNumberId, accessToken: f.accessToken, appSecret: f.appSecret || undefined }
      : { provider, name: f.name, url: f.url, senderId: f.senderId, bodyTemplate: f.bodyTemplate, idPath: f.idPath || undefined, authHeader: f.authHeader || undefined };
    try { await api("POST", `/orgs/${orgId}/channels`, body); notify("Channel added."); setF({ bodyTemplate: SMS_TEMPLATE, idPath: "data.request_id" }); onAdded(); }
    catch (x) { setErr((x as ApiError).message); } finally { setBusy(false); }
  };
  return (
    <form className="glass p-5 grid gap-3" onSubmit={submit} aria-label="Add a channel">
      <h2 className="text-[18px] font-bold m-0">Add a channel</h2>
      <div className="flex gap-2 flex-wrap" role="radiogroup" aria-label="Provider">
        {([["whatsapp_cloud", "WhatsApp Cloud API"], ["http_sms", "SMS gateway"], ["standin", "Stand-in for testing"]] as const).map(([k, l]) => (
          <button key={k} type="button" role="radio" aria-checked={provider === k} className={`btn btn-sm ${provider === k ? "btn-primary" : ""}`} onClick={() => setProvider(k)}>{l}</button>))}
      </div>
      {err && <div role="alert" className="tone-danger text-[14px]">{err}</div>}
      <div className="field"><label htmlFor="ch-name">Name</label><input id="ch-name" className="input" required value={f.name ?? ""} onChange={set("name")} placeholder={provider === "whatsapp_cloud" ? "Acme WhatsApp" : provider === "http_sms" ? "MSG91" : "Practice SMS"} /></div>
      {provider === "standin" && (<>
        <div className="field"><label htmlFor="ch-kind">Pretends to be</label><select id="ch-kind" className="input" value={kind} onChange={(e) => setKind(e.target.value as "sms" | "whatsapp")}><option value="sms">SMS</option><option value="whatsapp">WhatsApp</option></select></div>
        <p className="text-[13px] tone-warn m-0 flex gap-1.5"><FlaskConical size={15} className="shrink-0 mt-0.5" />A stand-in keeps every message in SampMail and sends nothing. Use it to try your application before your provider account is ready.</p>
      </>)}
      {provider === "whatsapp_cloud" && (<>
        <div className="field"><label htmlFor="ch-pnid">Phone number ID</label><input id="ch-pnid" className="input" required value={f.phoneNumberId ?? ""} onChange={set("phoneNumberId")} placeholder="From WhatsApp Manager → API setup" /></div>
        <div className="field"><label htmlFor="ch-token">Access token</label><input id="ch-token" className="input" type="password" required value={f.accessToken ?? ""} onChange={set("accessToken")} placeholder="A permanent system-user token" /></div>
        <div className="field"><label htmlFor="ch-secret">App secret (for delivery reports)</label><input id="ch-secret" className="input" type="password" value={f.appSecret ?? ""} onChange={set("appSecret")} placeholder="Meta app → Settings → Basic" /></div>
      </>)}
      {provider === "http_sms" && (<>
        <div className="grid md:grid-cols-2 gap-3">
          <div className="field"><label htmlFor="ch-url">Gateway URL</label><input id="ch-url" className="input" required value={f.url ?? ""} onChange={set("url")} placeholder="https://control.msg91.com/api/v5/flow" /></div>
          <div className="field"><label htmlFor="ch-sender">Sender ID</label><input id="ch-sender" className="input" required value={f.senderId ?? ""} onChange={set("senderId")} placeholder="ACMERT" /></div>
        </div>
        <div className="field"><label htmlFor="ch-auth">Authorisation header</label><input id="ch-auth" className="input" type="password" value={f.authHeader ?? ""} onChange={set("authHeader")} placeholder="authkey: your-key" /></div>
        <div className="field"><label htmlFor="ch-body">Request body</label><textarea id="ch-body" className="input font-mono text-[13px]" rows={3} value={f.bodyTemplate} onChange={set("bodyTemplate")} />
          <span className="text-[12px] muted">Fills in {"{{to}}"} (+91…), {"{{to_digits}}"}, {"{{text}}"}, {"{{sender}}"} and {"{{dlt}}"} (the DLT template ID for India). JSON or a form.</span></div>
        <div className="field"><label htmlFor="ch-idpath">Message ID in the answer</label><input id="ch-idpath" className="input" value={f.idPath ?? ""} onChange={set("idPath")} placeholder="data.request_id" /></div>
      </>)}
      <button className="btn btn-primary justify-self-start" type="submit" disabled={busy}><Plus size={16} /> {busy ? "Adding…" : "Add channel"}</button>
    </form>
  );
}

function SendBox({ orgId, ch, onSent }: { orgId: string; ch: Channel; onSent: () => void }) {
  const { notify } = useStore();
  const [to, setTo] = useState(""); const [text, setText] = useState(""); const [tpl, setTpl] = useState(""); const [params, setParams] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const send = async (e: FormEvent) => {
    e.preventDefault(); setErr(null);
    const template = tpl.trim() ? { name: tpl.trim(), params: params.split(",").map((s) => s.trim()).filter(Boolean) } : undefined;
    try {
      const r = await api<{ status: string }>("POST", `/orgs/${orgId}/channels/${ch.id}/send`, { to: to.trim(), ...(template ? { template } : { text }) });
      notify(r.status === "captured" ? "Kept in SampMail (stand-in): not sent." : "Queued to send."); setText(""); onSent();
    } catch (x) { setErr((x as ApiError).message); }
  };
  return (
    <form className="grid gap-2 mt-3" onSubmit={send} aria-label={`Send with ${ch.name}`}>
      {err && <div role="alert" className="tone-danger text-[13px]">{err}</div>}
      <div className="flex gap-2 flex-wrap">
        <input className="input max-w-[200px]" aria-label="To" placeholder="+919812345678" value={to} onChange={(e) => setTo(e.target.value)} required />
        {ch.kind === "whatsapp" && <input className="input max-w-[180px]" aria-label="Template name" placeholder="Template (optional)" value={tpl} onChange={(e) => setTpl(e.target.value)} />}
        {tpl ? <input className="input flex-1 min-w-[180px]" aria-label="Template values" placeholder="Values, separated by commas" value={params} onChange={(e) => setParams(e.target.value)} />
          : <input className="input flex-1 min-w-[200px]" aria-label="Message" placeholder="Message" value={text} onChange={(e) => setText(e.target.value)} required />}
        <button className="btn" type="submit"><Send size={15} /> Send</button>
      </div>
      {ch.kind === "whatsapp" && !ch.standin && <span className="text-[12px] muted">WhatsApp lets businesses start a conversation only with an approved template. Free text works within 24 hours of the person&rsquo;s last message.</span>}
    </form>
  );
}

export function WalletPanel({ compact = false }: { compact?: boolean }) {
  const { orgId } = useSession();
  const { go, notify } = useStore();
  const [w, setW] = useState<WalletView | null>(null); const [err, setErr] = useState<string | null>(null);
  const [amount, setAmount] = useState(""); const [low, setLow] = useState(""); const [cap, setCap] = useState("");
  const load = useCallback(() => api<WalletView>("GET", `/orgs/${orgId}/wallet`).then((x) => { setW(x); setLow(String(x.lowBalance / 100)); setCap(x.monthlyCap == null ? "" : String(x.monthlyCap / 100)); }).catch((e: ApiError) => setErr(e.message)), [orgId]);
  useEffect(() => { void load(); }, [load]);
  if (err) return compact ? null : <div role="alert" className="glass p-4 mt-4 tone-danger">{err}</div>;
  if (!w) return null;
  const cur = w.currency;
  const topUp = async (e: FormEvent) => {
    e.preventDefault(); setErr(null);
    try { const r = await api<{ number: string; total: number }>("POST", `/orgs/${orgId}/wallet/topup`, { amount: Math.round(Number(amount) * 100) }); notify(`Invoice ${r.number} for ${fmt(r.total, cur)} is ready. Pay it in Invoices; the money arrives when it's paid.`); setAmount(""); void load(); }
    catch (x) { setErr((x as ApiError).message); }
  };
  const saveSettings = async (e: FormEvent) => {
    e.preventDefault(); setErr(null);
    try { setW(await api<WalletView>("PUT", `/orgs/${orgId}/wallet/settings`, { lowBalance: Math.round(Number(low || 0) * 100), monthlyCap: cap.trim() ? Math.round(Number(cap) * 100) : null })); notify("Saved."); }
    catch (x) { setErr((x as ApiError).message); }
  };
  if (compact) return (
    <section className="glass p-4 flex items-center gap-3 flex-wrap" aria-label="Communication wallet">
      <Wallet size={22} className="tone-info" aria-hidden="true" />
      <div className="flex-1"><div className="text-[13px] muted">Communication wallet</div><strong className="text-[20px]">{fmt(w.balance, cur)}</strong>
        <span className="text-[13px] muted ml-2">{w.prices.map((p) => `${p.kind === "sms" ? "SMS" : "WhatsApp"} ${fmt(p.price, cur)}`).join(" · ")} per message</span></div>
      {w.balance < w.lowBalance && <span className="chip tone-warn">Running low</span>}
      <button className="btn btn-sm" onClick={() => go("billing")}>Top up</button>
    </section>);
  return (
    <div className="grid gap-3 mt-4" data-testid="wallet">
      {err && <div role="alert" className="glass p-3 tone-danger">{err}</div>}
      <div className="grid md:grid-cols-3 gap-3">
        <section className="glass p-5 grid gap-1 content-start">
          <span className="muted text-[13px]">Balance</span><strong className="text-[32px] font-extrabold">{fmt(w.balance, cur)}</strong>
          {w.balance < w.lowBalance && <span className="tone-warn text-[13px] flex gap-1"><CircleAlert size={14} /> Below your warning level</span>}
          <span className="text-[13px] muted">Pays for SMS and WhatsApp messages: {w.prices.map((p) => `${p.kind === "sms" ? "SMS" : "WhatsApp"} ${fmt(p.price, cur)}`).join(", ")} each{w.prices.some((p) => !p.confirmed) ? " (introductory prices)" : ""}. Failed messages are refunded.</span>
        </section>
        <form className="glass p-5 grid gap-2 content-start" onSubmit={topUp} aria-label="Top up">
          <strong>Top up</strong>
          <div className="flex gap-2"><input className="input" aria-label="Amount" inputMode="decimal" placeholder={`Amount in ${cur === "USD" ? "US$" : "₹"}`} value={amount} onChange={(e) => setAmount(e.target.value)} required />
            <button className="btn btn-primary shrink-0 whitespace-nowrap" type="submit">Create invoice</button></div>
          <span className="text-[12px] muted">From {fmt(w.limits.min, cur)}. {cur === "INR" ? "GST is added. " : ""}Pay online, by UPI or by bank transfer; the money arrives when the invoice is paid. Unpaid top-up invoices simply lapse.</span>
          {w.pending.map((p) => <div key={p.invoiceId} className="text-[13px] tone-info">Waiting for payment: {p.number} ({fmt(p.total, cur)})</div>)}
        </form>
        <form className="glass p-5 grid gap-2 content-start" onSubmit={saveSettings} aria-label="Wallet limits">
          <strong>Limits</strong>
          <label className="text-[13px] grid gap-1">Warn me below<input className="input" inputMode="decimal" value={low} onChange={(e) => setLow(e.target.value)} /></label>
          <label className="text-[13px] grid gap-1">Most to spend a month (empty for no limit)<input className="input" inputMode="decimal" value={cap} onChange={(e) => setCap(e.target.value)} /></label>
          <button className="btn btn-sm justify-self-start" type="submit">Save</button>
        </form>
      </div>
      <section className="glass p-5" aria-label="Wallet history">
        <div className="flex items-center gap-2 flex-wrap"><h2 className="text-[18px] font-bold m-0 flex-1">History</h2>
          {w.thisMonth.map((m) => <span key={m.channel ?? "x"} className="chip text-[12px]">This month {m.channel === "sms" ? "SMS" : m.channel === "whatsapp" ? "WhatsApp" : "other"}: {m.messages} · {fmt(m.spent, cur)}</span>)}</div>
        {w.ledger.length === 0 ? <p className="muted mt-2 mb-0">Nothing yet.</p> : (
          <table className="w-full text-[14px] mt-2"><tbody>{w.ledger.map((l) => (
            <tr key={l.id} className="border-t border-white/10"><td className="py-1.5 muted text-[13px] w-[190px]">{new Date(l.at).toLocaleString()}</td><td>{l.description}{l.by ? <span className="muted"> · {l.by}</span> : null}</td>
              <td className={`text-right font-semibold ${l.amount > 0 ? "tone-ok" : ""}`}>{l.amount > 0 ? "+" : "−"}{fmt(Math.abs(l.amount), cur)}</td></tr>))}</tbody></table>)}
      </section>
    </div>
  );
}

/** SMS and WhatsApp: channels from the organisation's own providers, sending, and what happened to each message. */
export function Messaging() {
  const { orgId, org } = useSession();
  const { notify } = useStore();
  const [data, setData] = useState<{ channels: (Channel & {})[]; wallet: boolean } | null>(null);
  const [msgs, setMsgs] = useState<Msg[]>([]); const [err, setErr] = useState<string | null>(null);
  const manage = can(org, "modules.manage");
  const load = useCallback(() => {
    if (!orgId) return;
    api<{ channels: Channel[]; wallet: boolean }>("GET", `/orgs/${orgId}/channels`).then(setData).catch((e: ApiError) => setErr(e.message));
    api<Msg[]>("GET", `/orgs/${orgId}/channel-messages`).then(setMsgs).catch(() => null);
  }, [orgId]);
  useEffect(() => { load(); }, [load]);
  const patch = async (ch: Channel, b: Record<string, unknown>) => { try { await api("PATCH", `/orgs/${orgId}/channels/${ch.id}`, b); load(); } catch (x) { setErr((x as ApiError).message); } };
  const remove = async (ch: Channel) => { if (!window.confirm(`Remove “${ch.name}” and its message history?`)) return; try { await api("DELETE", `/orgs/${orgId}/channels/${ch.id}`); notify("Channel removed."); load(); } catch (x) { setErr((x as ApiError).message); } };
  return (
    <div className="max-w-[1200px] mx-auto">
      <div className="flex items-center gap-3 flex-wrap"><MessageSquare size={26} className="tone-info" aria-hidden="true" /><h1 className="text-[32px] font-extrabold m-0">SMS and WhatsApp</h1>
        <span className="flex-1" /><button className="btn" aria-label="Refresh" onClick={load}><RefreshCw size={16} /></button></div>
      <p className="muted mt-1 max-w-[820px]">Send text messages and WhatsApp messages next to email, through your own provider accounts. Applications use the same API key as for email: <code>POST /v1/messages/channel</code>.</p>
      {err && <div role="alert" className="glass p-3 mt-3 tone-danger">{err}</div>}
      {data?.wallet && can(org, "billing.manage") && <div className="mt-4"><WalletPanel compact /></div>}
      <div className="grid gap-3 mt-4">
        {data && data.channels.length === 0 && <div className="glass p-5 muted">No channels yet. Add your WhatsApp Cloud API number or your SMS gateway below, or a stand-in to try things out first.</div>}
        {data?.channels.map((ch) => (
          <section key={ch.id} className="glass p-5" aria-label={`Channel ${ch.name}`} style={{ borderColor: `${KIND[ch.kind].c[0]}55` }}>
            <div className="flex items-center gap-2 flex-wrap">
              <span className="h-3 w-10 rounded-full" style={{ background: `linear-gradient(90deg, ${KIND[ch.kind].c[0]}, ${KIND[ch.kind].c[1]})` }} />
              <h2 className="text-[18px] font-bold m-0">{ch.name}</h2>
              <span className="chip text-[12px]">{KIND[ch.kind].label}</span>
              {ch.isDefault && <span className="chip text-[12px] tone-ok"><Star size={11} /> Used by applications</span>}
              {ch.standin && <span className="chip text-[12px] tone-warn"><FlaskConical size={11} /> Stand-in: nothing is sent</span>}
              {ch.paused && <span className="chip text-[12px] tone-danger">Paused</span>}
              <span className="flex-1" />
              {manage && !ch.isDefault && <button className="btn btn-sm" onClick={() => void patch(ch, { isDefault: true })}>Use for applications</button>}
              {manage && <button className="icon-btn" aria-label={ch.paused ? `Resume ${ch.name}` : `Pause ${ch.name}`} onClick={() => void patch(ch, { paused: !ch.paused })}>{ch.paused ? <Play size={15} /> : <Pause size={15} />}</button>}
              {manage && <button className="icon-btn" aria-label={`Remove ${ch.name}`} onClick={() => void remove(ch)}><Trash2 size={15} /></button>}
            </div>
            <div className="text-[13px] muted mt-1">{ch.providerLabel}{ch.config.senderId ? ` · sender ${ch.config.senderId}` : ""}{ch.config.phoneNumberId ? ` · number ID ${ch.config.phoneNumberId}` : ""}
              {ch.last30 ? ` · last 30 days: ${ch.last30.total} messages, ${ch.last30.delivered} delivered, ${ch.last30.failed} failed${ch.last30.captured ? `, ${ch.last30.captured} kept (stand-in)` : ""}` : ""}</div>
            {ch.statusUrl && <div className="text-[12px] mt-2 flex gap-2 items-center flex-wrap"><span className="muted">Delivery reports URL for your gateway:</span><code className="truncate max-w-[520px]">{ch.statusUrl}</code><button className="icon-btn" aria-label="Copy delivery reports URL" onClick={() => copy(ch.statusUrl!, notify)}><Copy size={13} /></button></div>}
            {ch.whatsappWebhook && <div className="text-[12px] mt-2 grid gap-1">
              <div className="flex gap-2 items-center flex-wrap"><span className="muted">Webhook in your Meta app:</span><code>{ch.whatsappWebhook.url}</code><button className="icon-btn" aria-label="Copy webhook URL" onClick={() => copy(ch.whatsappWebhook!.url, notify)}><Copy size={13} /></button>
                <span className="muted">verify token</span><code>{ch.whatsappWebhook.verifyToken}</code></div>
              {!ch.whatsappWebhook.signed && <span className="tone-warn">Add the app secret so SampMail can trust delivery reports.</span>}</div>}
            {manage && orgId && <SendBox orgId={orgId} ch={ch} onSent={load} />}
          </section>))}
      </div>
      <section className="glass p-5 mt-3" aria-label="Recent messages">
        <h2 className="text-[18px] font-bold m-0">Recent messages</h2>
        {msgs.length === 0 ? <p className="muted mt-2 mb-0">Nothing sent yet.</p> : (
          <table className="w-full text-[14px] mt-2"><thead><tr className="text-left muted"><th className="font-semibold py-1">When</th><th className="font-semibold">Channel</th><th className="font-semibold">To</th><th className="font-semibold">Message</th><th className="font-semibold">Status</th><th className="font-semibold text-right">Cost</th></tr></thead>
            <tbody>{msgs.map((m) => (
              <tr key={m.id} className="border-t border-white/10 align-top"><td className="py-1.5 text-[13px] muted whitespace-nowrap">{new Date(m.created_at).toLocaleString()}</td><td>{m.channel}</td><td className="whitespace-nowrap">{m.to_phone}</td>
                <td className="max-w-[340px]"><span className="line-clamp-2">{m.is_template ? `Template: ${m.preview}` : m.preview}</span>{m.error && <div className="text-[12px] muted">{m.error}</div>}</td>
                <td><span className={`chip text-[12px] ${STATUS[m.status] ?? ""}`}>{m.status === "captured" ? "kept (stand-in)" : m.status}</span></td>
                <td className="text-right whitespace-nowrap">{m.currency ? fmt(m.cost_minor, m.currency) : "—"}</td></tr>))}</tbody></table>)}
      </section>
      {manage && orgId && <div className="mt-3"><AddChannel orgId={orgId} onAdded={load} /></div>}
    </div>
  );
}
