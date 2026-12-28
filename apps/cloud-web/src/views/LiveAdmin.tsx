"use client";

import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { ArrowLeft, BarChart3, Building2, CircleAlert, Fingerprint, Handshake, KeyRound, LayoutTemplate, Mail, Megaphone, Plus, RefreshCw, Search, Send, Sparkles, Trash2, Users, Workflow, type LucideIcon } from "lucide-react";
import { useSession } from "@/lib/session";
import { useStore } from "@/lib/store";
import { api, ApiError } from "@/lib/api";
import { inr, money } from "@/lib/money";
import { InfoButton } from "@/components/InfoButton";
import { AiModelsTab } from "./LiveAdminAi";
import { SellerTab } from "./LiveAdminSeller";
import { ServicesTab } from "./LiveAdminServices";
import { PlatformProviders } from "./LiveProviders";

/** Live super admin for SampMail's platform team (PLATFORM_ADMIN_EMAILS with MFA), on Cloud and Core. */

type Tab = "overview" | "orgs" | "people" | "features" | "services" | "ai" | "prices" | "seller" | "payments" | "invoices" | "resellers" | "providers" | "staff";
interface Overview {
  product: "cloud" | "core";
  counts: { organisations: number; suspended: number; users: number; users_mfa: number; mailboxes: number; domains: number; modules: number };
  mail: { last24h: number; accepted24h: number; bounced24h: number; complained24h: number; waiting: number; oldest_waiting_s: number | null };
  daily: { day: string; n: number; bounced: number }[];
  top: { id: string; name: string; sent: number; bounced: number; complained: number }[];
  billing: { trialing: number; paying: number; overdue: number; mrr_paise: number; open_paise: number; overdue_paise: number; paid30_paise: number; resellers_pending: number; usd?: { mrr_cents: number; open_cents: number; overdue_cents: number; paid30_cents: number } } | null;
}
interface OrgRow { id: string; name: string; slug: string; created_at: string; suspended_at: string | null; suspended_reason: string | null; reseller: string | null; plan_id: string | null; plan_status: string | null; seats: number | null; members: number; mailboxes: number; sent30d: number; owner_email: string | null }
interface OrgDomain { id: string; name: string; verified_at: string | null; dmarc_report_to: string | null; dmarc_report_permission: { type: string; host: string; value: string } | null }
interface OrgDetail extends Omit<OrgRow, "members" | "mailboxes"> {
  require_mfa: boolean; is_reseller: boolean;
  members: { id: string; email: string; name: string; role: string; mfa: boolean; disabled_at: string | null }[];
  domains: OrgDomain[];
  modules: { id: string; slug: string; name: string; from_email: string; paused_at: string | null; sent24h: number }[];
  invoices: { id: string; number: string; status: string; currency: string; total_paise: number; issued_at: string; due_at: string }[];
  audit: { action: string; target: string | null; at: string; actor: string | null }[];
  usage: { sent30d: number; bounced30d: number; complained30d: number; waiting: number };
  subscription: { plan: string; planName: string; status: string; seats: number; trialEndsAt: string | null; periodEnd: string } | null;
}
interface Person { id: string; email: string; name: string; mfa: boolean; created_at: string; disabled_at: string | null; organisations: number; last_seen_at: string | null; platformAdmin: boolean }
type Feature = "transactional" | "campaigns" | "automation" | "sharedInboxes" | "templates" | "deliveryReports" | "ai" | "sso";
interface PlanRow { id: string; name: string; description: string | null; active: boolean; sort: number; self_serve: boolean; trial_plan: boolean; price_paise: number | null; reseller_price_paise: number | null; price_usd_cents: number | null; reseller_price_usd_cents: number | null; monthly_price_paise: number | null; monthly_price_usd_cents: number | null; sends_per_seat: number | null; ai_actions_per_seat: number | null; min_seats: number; sso_enforce: boolean; report_days: number | null; price_confirmed: boolean; mailbox_quota_mb: number; included_sends: number | null; features: Record<Feature, boolean>; subscribers: number }

const day = (s: string) => new Date(s).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });
const when = (s: string) => new Date(s).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const pct = (a: number, b: number) => (b ? `${((a / b) * 100).toFixed(a / b < 0.01 ? 2 : 1)}%` : "—");
const n = (x: number) => x.toLocaleString("en-IN");
const errOf = (e: unknown) => (e as ApiError).message ?? "Something went wrong.";

export function LiveAdmin() {
  const { me } = useSession();
  const [tab, setTab] = useState<Tab>("overview");
  const [o, setO] = useState<Overview | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(async () => { try { setO(await api<Overview>("GET", "/platform/overview")); setErr(null); } catch (e) { setErr(errOf(e)); } }, []);
  useEffect(() => { if (me?.platformAdmin) void load(); }, [me?.platformAdmin, load]);

  if (!me?.platformAdmin) return <Panel title="Super Admin"><p className="muted m-0">Only SampMail's platform team can open this. The server's PLATFORM_ADMIN_EMAILS setting lists who that is.</p></Panel>;
  const cloud = o?.product === "cloud";
  const has = (p: string) => (me.platformPermissions ?? []).includes(p) || me.platformRole === undefined;
  const tabs: [Tab, string][] = [["overview", "Overview"], ["orgs", "Organisations"], ["people", "People"]];
  if (has("platform.features")) tabs.push(["features", "Features"]);
  if (has("platform.infrastructure")) tabs.push(["services", "Services"], ["ai", "AI models"]);
  if (cloud && has("platform.billing")) tabs.push(["prices", "Plans and prices"], ["seller", "Seller and payments"], ["payments", "Payments to confirm"], ["invoices", "Unpaid invoices"], ["resellers", "Resellers"]);
  tabs.push(["providers", "Hosting providers"]);
  tabs.push(["staff", "Platform team"]);
  return (
    <div className="max-w-[1280px] mx-auto">
      <div className="flex items-center gap-3 flex-wrap">
        <h1 className="text-[32px] font-extrabold">Super Admin</h1><InfoButton id="admin" />
        <span className="chip tone-ok"><span className="dot" /> Live · SampMail {o ? (cloud ? "Cloud" : "Core") : ""}</span>
        <span className="flex-1" /><button className="btn" aria-label="Refresh" onClick={() => void load()}><RefreshCw size={16} /></button>
      </div>
      <p className="muted mt-1 max-w-[820px]">The whole platform, for SampMail's own team. Every action here is written to the audit log under your name.</p>
      {err && <div role="alert" className="glass p-4 mt-4 tone-danger">{err}</div>}
      {o && <>
        <div className="tabs mt-5" role="tablist" aria-label="Super admin sections">{tabs.map(([k, l]) => <button key={k} role="tab" aria-selected={tab === k} className="tab" onClick={() => setTab(k)}>{l}{k === "resellers" && o.billing?.resellers_pending ? ` (${o.billing.resellers_pending})` : ""}</button>)}</div>
        {tab === "overview" && <OverviewTab o={o} />}
        {tab === "orgs" && <Orgs cloud={cloud} />}
        {tab === "people" && <People />}
        {tab === "features" && <Features />}
        {tab === "services" && <ServicesTab />}
        {tab === "ai" && <AiModelsTab />}
        {tab === "prices" && <Prices />}
        {tab === "seller" && <SellerTab />}
        {tab === "payments" && <Payments />}
        {tab === "invoices" && <Invoices />}
        {tab === "resellers" && <Resellers onChange={load} />}
        {tab === "providers" && <PlatformProviders canEdit={has("platform.infrastructure")} />}
        {tab === "staff" && <Staff canEdit={has("platform.staff")} />}
      </>}
    </div>
  );
}

function Panel({ title, children }: { title: string; children: ReactNode }) {
  return <div className="max-w-[720px] mx-auto glass p-6 mt-6 grid gap-2"><h1 className="text-[26px] font-extrabold">{title}</h1>{children}</div>;
}
function Tile({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: string }) {
  return <div className="glass p-4"><div className="text-[13px] muted">{label}</div><div className={`display text-[24px] font-extrabold ${tone ?? ""}`}>{value}</div>{sub && <div className="text-[12px] faint">{sub}</div>}</div>;
}

function OverviewTab({ o }: { o: Overview }) {
  const m = o.mail;
  const bounce = m.last24h ? m.bounced24h / m.last24h : 0, spam = m.accepted24h ? m.complained24h / m.accepted24h : 0;
  const max = Math.max(1, ...o.daily.map((d) => d.n));
  return (
    <div className="grid gap-4 mt-4">
      <section className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4" aria-label="Platform">
        <Tile label="Organisations" value={n(o.counts.organisations)} sub={o.counts.suspended ? `${o.counts.suspended} suspended` : "None suspended"} />
        <Tile label="People" value={n(o.counts.users)} sub={`${pct(o.counts.users_mfa, o.counts.users)} use MFA`} />
        <Tile label="Mailboxes" value={n(o.counts.mailboxes)} sub={`${n(o.counts.domains)} verified domains`} />
        <Tile label="Senders (modules)" value={n(o.counts.modules)} />
      </section>
      <section className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4" aria-label="Mail in the last 24 hours">
        <Tile label="Emails, last 24 hours" value={n(m.last24h)} sub={`${n(m.accepted24h)} handed over to receivers`} />
        <Tile label="Bounced or failed" value={pct(m.bounced24h, m.last24h)} sub={`${n(m.bounced24h)} emails`} tone={bounce >= 0.05 ? "tone-danger" : bounce >= 0.02 ? "tone-warn" : ""} />
        <Tile label="Spam reports" value={pct(m.complained24h, m.accepted24h)} sub={`${n(m.complained24h)} reports`} tone={spam >= 0.003 ? "tone-danger" : spam >= 0.001 ? "tone-warn" : ""} />
        <Tile label="Waiting to send" value={n(m.waiting)} sub={m.oldest_waiting_s ? `Oldest ${m.oldest_waiting_s < 120 ? `${m.oldest_waiting_s} s` : `${Math.round(m.oldest_waiting_s / 60)} min`}` : "Nothing waiting"} tone={(m.oldest_waiting_s ?? 0) > 900 ? "tone-warn" : ""} />
      </section>
      {o.billing && (
        <section className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4" aria-label="Billing">
          <Tile label="Monthly recurring revenue" value={both(o.billing.mrr_paise, o.billing.usd?.mrr_cents)} sub="Before tax; India in ₹, everyone else in US$; resellers' clients at wholesale" />
          <Tile label="Customers" value={`${n(o.billing.paying)} paying`} sub={`${n(o.billing.trialing)} on trial`} />
          <Tile label="Unpaid invoices" value={both(o.billing.open_paise, o.billing.usd?.open_cents)} sub={o.billing.overdue_paise || o.billing.usd?.overdue_cents ? `${both(o.billing.overdue_paise, o.billing.usd?.overdue_cents)} overdue · ${o.billing.overdue} organisations` : "Nothing overdue"} tone={o.billing.overdue_paise || o.billing.usd?.overdue_cents ? "tone-warn" : ""} />
          <Tile label="Paid in the last 30 days" value={both(o.billing.paid30_paise, o.billing.usd?.paid30_cents)} />
        </section>
      )}
      <div className="grid gap-4 lg:grid-cols-2">
        <section className="glass p-5 grid gap-2 content-start" aria-label="Emails per day">
          <b>Emails per day (India time)</b>
          {o.daily.length === 0 ? <p className="muted m-0">No emails in the last 7 days.</p> : o.daily.map((d) => (
            <div key={d.day} className="grid grid-cols-[90px_1fr_80px] items-center gap-2 text-[13px]">
              <span className="muted">{day(d.day)}</span>
              <span className="h-3 rounded-full bg-[var(--border)] overflow-hidden"><span className="block h-full rounded-full bg-[var(--accent)]" style={{ width: `${(d.n / max) * 100}%` }} /></span>
              <span className="text-right">{n(d.n)}</span>
            </div>
          ))}
        </section>
        <section className="glass p-2 scroll-x" aria-label="Busiest senders">
          <b className="block p-3">Busiest organisations, last 24 hours</b>
          {o.top.length === 0 ? <p className="muted px-3 pb-3 m-0">Nothing sent.</p> : (
            <table className="w-full text-[14px] border-collapse">
              <thead><tr className="text-left muted text-[13px]"><th className="p-2 font-semibold">Organisation</th><th className="p-2 font-semibold text-right">Sent</th><th className="p-2 font-semibold text-right">Bounced</th><th className="p-2 font-semibold text-right">Spam reports</th></tr></thead>
              <tbody>{o.top.map((t) => (
                <tr key={t.id} className="border-t border-[var(--border)]"><td className="p-2">{t.name}</td><td className="p-2 text-right">{n(t.sent)}</td>
                  <td className={`p-2 text-right ${t.sent >= 100 && t.bounced / t.sent >= 0.05 ? "tone-danger" : ""}`}>{pct(t.bounced, t.sent)}</td>
                  <td className={`p-2 text-right ${t.sent >= 100 && t.complained / t.sent >= 0.003 ? "tone-danger" : ""}`}>{pct(t.complained, t.sent)}</td></tr>
              ))}</tbody>
            </table>
          )}
        </section>
      </div>
    </div>
  );
}

function SearchBox({ onSearch, placeholder }: { onSearch: (q: string) => void; placeholder: string }) {
  const [q, setQ] = useState("");
  return (
    <form className="flex gap-2 max-w-[560px]" onSubmit={(e) => { e.preventDefault(); onSearch(q.trim()); }} role="search">
      <input className="input flex-1" aria-label="Search" placeholder={placeholder} value={q} onChange={(e) => setQ(e.target.value)} />
      <button className="btn"><Search size={15} /> Search</button>
    </form>
  );
}

function Orgs({ cloud }: { cloud: boolean }) {
  const [q, setQ] = useState(""); const [page, setPage] = useState(1);
  const [data, setData] = useState<{ rows: OrgRow[]; more: boolean } | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(async () => { try { setData(await api("GET", `/platform/orgs?q=${encodeURIComponent(q)}&page=${page}`)); } catch (e) { setErr(errOf(e)); } }, [q, page]);
  useEffect(() => { void load(); }, [load]);
  if (open) return <OrgView id={open} cloud={cloud} onBack={() => { setOpen(null); void load(); }} />;
  return (
    <div className="grid gap-3 mt-4">
      <SearchBox placeholder="Name, domain or a member's email" onSearch={(x) => { setQ(x); setPage(1); }} />
      {err && <div role="alert" className="tone-danger">{err}</div>}
      <section className="glass p-2 scroll-x" aria-label="Organisations">
        {data && data.rows.length === 0 ? <p className="muted p-4 m-0">No organisations match.</p> : (
          <table className="w-full text-[14px] border-collapse min-w-[900px]">
            <thead><tr className="text-left muted text-[13px]"><th className="p-3 font-semibold">Organisation</th>{cloud && <th className="p-3 font-semibold">Plan</th>}<th className="p-3 font-semibold text-right">People</th><th className="p-3 font-semibold text-right">Mailboxes</th><th className="p-3 font-semibold text-right">Emails, 30 days</th><th className="p-3 font-semibold">Since</th><th className="p-3 font-semibold">Status</th></tr></thead>
            <tbody>{data?.rows.map((r) => (
              <tr key={r.id} className="border-t border-[var(--border)] cursor-pointer hover:bg-[var(--hover)]" onClick={() => setOpen(r.id)}>
                <td className="p-3"><button className="bg-transparent border-0 p-0 cursor-pointer font-semibold text-[var(--ink)] text-left" onClick={() => setOpen(r.id)}>{r.name}</button><div className="text-[12px] muted">{r.owner_email ?? "No owner"}{r.reseller ? ` · client of ${r.reseller}` : ""}</div></td>
                {cloud && <td className="p-3">{r.plan_id ? `${r.plan_id[0].toUpperCase()}${r.plan_id.slice(1)} · ${r.seats}` : "—"}<div className="text-[12px] muted">{r.plan_status?.replace("_", " ")}</div></td>}
                <td className="p-3 text-right">{r.members}</td><td className="p-3 text-right">{r.mailboxes}</td><td className="p-3 text-right">{n(r.sent30d)}</td>
                <td className="p-3">{day(r.created_at)}</td>
                <td className="p-3">{r.suspended_at ? <span className="chip tone-danger"><span className="dot" />Suspended</span> : <span className="chip tone-ok"><span className="dot" />Active</span>}</td>
              </tr>
            ))}</tbody>
          </table>
        )}
      </section>
      <div className="flex gap-2">{page > 1 && <button className="btn btn-sm" onClick={() => setPage(page - 1)}>Previous</button>}{data?.more && <button className="btn btn-sm" onClick={() => setPage(page + 1)}>Next</button>}</div>
    </div>
  );
}

function OrgView({ id, cloud, onBack }: { id: string; cloud: boolean; onBack: () => void }) {
  const { notify } = useStore();
  const [d, setD] = useState<OrgDetail | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const [seats, setSeats] = useState("25");
  const [days, setDays] = useState("14");
  useEffect(() => { api<OrgDetail>("GET", `/platform/orgs/${id}`).then(setD).catch((e) => setErr(errOf(e))); }, [id]);
  const act = async (method: "POST" | "PUT", path: string, body: object, done: string) => {
    try { setD(await api<OrgDetail>(method, `/platform/orgs/${id}${path}`, body)); setErr(null); notify(done); } catch (e) { setErr(errOf(e)); }
  };
  if (!d) return <div className="mt-4">{err ? <div role="alert" className="tone-danger">{err}</div> : <p className="muted">Loading…</p>}</div>;
  const suspend = (e: FormEvent) => { e.preventDefault(); if (window.confirm(`Suspend ${d.name}? Nothing more is sent until you restore it.`)) void act("POST", "/suspension", { suspend: true, reason }, `${d.name} is suspended.`); };
  const u = d.usage;
  return (
    <div className="grid gap-4 mt-4">
      <div className="flex gap-2 items-center flex-wrap"><button className="btn btn-sm" onClick={onBack}><ArrowLeft size={14} /> Organisations</button><h2 className="text-[22px] font-extrabold m-0">{d.name}</h2>{d.reseller && <span className="chip">Client of {d.reseller}</span>}{d.is_reseller && <span className="chip">Reseller</span>}</div>
      {err && <div role="alert" className="glass p-4 tone-danger">{err}</div>}
      {d.suspended_at && <div role="alert" className="glass p-4 tone-danger flex gap-2 items-center flex-wrap"><CircleAlert size={18} />Suspended {when(d.suspended_at)}: {d.suspended_reason}. Nothing is sent; queued emails are held.<span className="flex-1" /><button className="btn btn-sm" onClick={() => void act("POST", "/suspension", { suspend: false }, `${d.name} is restored.`)}>Restore</button></div>}
      <section className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Tile label="Emails, 30 days" value={n(u.sent30d)} />
        <Tile label="Bounced or failed" value={pct(u.bounced30d, u.sent30d)} tone={u.sent30d >= 100 && u.bounced30d / u.sent30d >= 0.05 ? "tone-danger" : ""} />
        <Tile label="Spam reports" value={pct(u.complained30d, u.sent30d)} tone={u.sent30d >= 100 && u.complained30d / u.sent30d >= 0.003 ? "tone-danger" : ""} />
        <Tile label="Waiting to send" value={n(u.waiting)} />
      </section>
      <div className="grid gap-4 lg:grid-cols-2">
        <section className="glass p-5 grid gap-3 content-start">
          <b>Actions</b>
          {!d.suspended_at && (
            <form className="grid gap-2" onSubmit={suspend} aria-label="Suspend organisation">
              <div className="field"><label htmlFor="pa-reason">Suspend: reason shown to the organisation</label><input id="pa-reason" className="input" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. phishing reports" required /></div>
              <div><button className="btn tone-danger">Suspend organisation</button></div>
            </form>
          )}
          {cloud && d.subscription && !d.reseller && (
            <>
              <div className="text-[14px]">Plan: <b>{d.subscription.planName}</b>, {d.subscription.seats} seats, {d.subscription.status.replace("_", " ")}{d.subscription.trialEndsAt ? `, trial ends ${day(d.subscription.trialEndsAt)}` : ""}.</div>
              {["trialing", "expired"].includes(d.subscription.status) && (
                <form className="flex gap-2 items-end" onSubmit={(e) => { e.preventDefault(); void act("POST", "/trial", { days: Number(days) }, "Trial extended."); }}>
                  <div className="field"><label htmlFor="pa-days">Extend trial by (days)</label><input id="pa-days" type="number" min={1} max={90} className="input w-[120px]" value={days} onChange={(e) => setDays(e.target.value)} /></div>
                  <button className="btn">Extend trial</button>
                </form>
              )}
              <form className="flex gap-2 items-end" onSubmit={(e) => { e.preventDefault(); if (window.confirm(`Put ${d.name} on Enterprise with ${seats} seats? SampMail's self-serve billing won't invoice it; your agreement covers payment.`)) void act("PUT", "/plan", { planId: "enterprise", seats: Number(seats) }, "Enterprise plan set."); }}>
                <div className="field"><label htmlFor="pa-seats">Enterprise by agreement: seats</label><input id="pa-seats" type="number" min={1} className="input w-[120px]" value={seats} onChange={(e) => setSeats(e.target.value)} /></div>
                <button className="btn">Set Enterprise</button>
              </form>
            </>
          )}
        </section>
        <section className="glass p-5 grid gap-2 content-start">
          <b>People</b>
          {d.members.map((m) => <div key={m.id} className="flex gap-2 text-[14px]"><span className="flex-1">{m.name} <span className="muted">{m.email}</span></span><span className="chip">{m.role}</span>{!m.mfa && <span className="chip tone-warn">No MFA</span>}{m.disabled_at && <span className="chip tone-danger">Disabled</span>}</div>)}
          <b className="mt-2">Domains</b>
          {d.domains.length ? d.domains.map((x) => <DomainReports key={x.id} d={x} onSave={(reportTo) => act("PUT", `/domains/${x.id}/dmarc-reports`, { reportTo }, reportTo ? `DMARC reports for ${x.name} go to ${reportTo}. Update its DMARC record.` : `${x.name}'s DMARC record no longer asks for reports. Update it in DNS.`)} />) : <span className="muted text-[14px]">None</span>}
          <b className="mt-2">Senders</b>
          {d.modules.length ? d.modules.map((x) => <div key={x.id} className="text-[14px]">{x.name} <span className="muted">{x.from_email} · {n(x.sent24h)} in 24 h{x.paused_at ? " · paused" : ""}</span></div>) : <span className="muted text-[14px]">None</span>}
        </section>
      </div>
      {cloud && d.invoices.length > 0 && (
        <section className="glass p-5 grid gap-1"><b>Invoices</b>{d.invoices.map((i) => <div key={i.id} className="text-[14px] flex gap-3"><span className="mono">{i.number}</span><span>{day(i.issued_at)}</span><span className="flex-1">{money(i.total_paise, i.currency)}</span><span className="chip">{i.status}</span></div>)}</section>
      )}
      <section className="glass p-5 grid gap-1" aria-label="Recent activity"><b>Recent activity</b>{d.audit.map((a, i) => <div key={i} className="text-[13px] flex gap-3"><span className="muted w-[130px] shrink-0">{when(a.at)}</span><span className="mono">{a.action}</span><span className="muted">{a.target}{a.actor ? ` · ${a.actor}` : ""}</span></div>)}</section>
    </div>
  );
}

/** A domain and the mailbox that gets its DMARC reports. */
function DomainReports({ d, onSave }: { d: OrgDomain; onSave: (reportTo: string | null) => Promise<void> }) {
  const [to, setTo] = useState(d.dmarc_report_to ?? "");
  const id = `pa-dmarc-${d.id}`, p = d.dmarc_report_permission;
  return (
    <div className="grid gap-1 text-[14px] pb-2">
      <div>{d.name} <span className={d.verified_at ? "tone-ok" : "muted"}>{d.verified_at ? "verified" : "not verified"}</span></div>
      <form className="flex gap-2 items-end flex-wrap" onSubmit={(e) => { e.preventDefault(); void onSave(to.trim() || null); }} aria-label={`DMARC reports for ${d.name}`}>
        <div className="field flex-1 min-w-[200px]"><label htmlFor={id}>Send DMARC reports to</label><input id={id} type="email" className="input" value={to} onChange={(e) => setTo(e.target.value)} placeholder={`dmarc@${d.name} (empty: no reports)`} /></div>
        <button className="btn" disabled={to.trim().toLowerCase() === (d.dmarc_report_to ?? "")}>Save</button>
      </form>
      {p && <p className="m-0 text-[13px]">This mailbox is on another domain, so that domain must allow it. Until it publishes this record, most receivers send no reports: <span className="mono break-all">{p.type} {p.host} = {p.value}</span></p>}
    </div>
  );
}

function People() {
  const { notify } = useStore();
  const [q, setQ] = useState(""); const [page, setPage] = useState(1);
  const [data, setData] = useState<{ rows: Person[]; more: boolean } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(async () => { try { setData(await api("GET", `/platform/users?q=${encodeURIComponent(q)}&page=${page}`)); } catch (e) { setErr(errOf(e)); } }, [q, page]);
  useEffect(() => { void load(); }, [load]);
  const toggle = async (p: Person) => {
    const disable = !p.disabled_at;
    if (disable && !window.confirm(`Disable ${p.email}? They're signed out everywhere and can't sign in until you enable them again.`)) return;
    try { await api("POST", `/platform/users/${p.id}/disabled`, { disable }); notify(disable ? `${p.email} is disabled.` : `${p.email} can sign in again.`); setErr(null); await load(); } catch (e) { setErr(errOf(e)); }
  };
  const resetMfa = async (p: Person) => {
    if (!window.confirm(`Turn off two-step sign-in for ${p.email}? Check it's really them first. They're signed out everywhere, every organisation they belong to sees it in its audit log, and they're emailed.`)) return;
    try { await api("POST", `/platform/users/${p.id}/mfa-reset`); notify(`Two-step sign-in turned off for ${p.email}.`); setErr(null); await load(); } catch (e) { setErr(errOf(e)); }
  };
  return (
    <div className="grid gap-3 mt-4">
      <SearchBox placeholder="Name or email" onSearch={(x) => { setQ(x); setPage(1); }} />
      {err && <div role="alert" className="tone-danger">{err}</div>}
      <section className="glass p-2 scroll-x" aria-label="People">
        <table className="w-full text-[14px] border-collapse min-w-[760px]">
          <thead><tr className="text-left muted text-[13px]"><th className="p-3 font-semibold">Person</th><th className="p-3 font-semibold text-right">Organisations</th><th className="p-3 font-semibold">MFA</th><th className="p-3 font-semibold">Last seen</th><th className="p-3 font-semibold">Joined</th><th className="p-3" /></tr></thead>
          <tbody>{data?.rows.map((p) => (
            <tr key={p.id} className="border-t border-[var(--border)]">
              <td className="p-3"><b>{p.name}</b>{p.platformAdmin && <span className="chip ml-2">Platform team</span>}<div className="text-[12px] muted">{p.email}</div></td>
              <td className="p-3 text-right">{p.organisations}</td>
              <td className="p-3 whitespace-nowrap">{p.mfa ? <><span className="tone-ok">On</span> <button className="btn btn-sm btn-ghost ml-1" onClick={() => void resetMfa(p)} aria-label={`Reset two-step sign-in for ${p.email}`}>Reset</button></> : <span className="tone-warn">Off</span>}</td>
              <td className="p-3">{p.last_seen_at ? when(p.last_seen_at) : "—"}</td>
              <td className="p-3">{day(p.created_at)}</td>
              <td className="p-3 text-right">{p.disabled_at ? <><span className="chip tone-danger mr-2">Disabled</span><button className="btn btn-sm" onClick={() => void toggle(p)}>Enable</button></> : <button className="btn btn-sm" onClick={() => void toggle(p)}>Disable</button>}</td>
            </tr>
          ))}</tbody>
        </table>
      </section>
      <div className="flex gap-2">{page > 1 && <button className="btn btn-sm" onClick={() => setPage(page - 1)}>Previous</button>}{data?.more && <button className="btn btn-sm" onClick={() => setPage(page + 1)}>Next</button>}</div>
    </div>
  );
}

interface StaffList { product: "cloud" | "core"; roles: { id: string; label: string; description: string; permissions: string[] }[]; permissions: Record<string, string>; staff: { id: string | null; email: string; name: string | null; mfa: boolean; role: string; bootstrap: boolean; created_at: string | null; added_by: string | null }[] }
const ROLE_TONES: Record<string, string> = { super_admin: "#FF7185", infrastructure_admin: "#00CFE8", finance_admin: "#E7C58B", support_executive: "#00CFA6", security_admin: "#875CFF", compliance_officer: "#315CF5" };

/** SampMail's own team: who has which platform role. Super admins from PLATFORM_ADMIN_EMAILS can't be changed here. */
function Staff({ canEdit }: { canEdit: boolean }) {
  const { notify } = useStore();
  const [d, setD] = useState<StaffList | null>(null);
  const [email, setEmail] = useState(""); const [role, setRole] = useState("support_executive");
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(async () => { try { setD(await api<StaffList>("GET", "/platform/staff")); } catch (e) { setErr(errOf(e)); } }, []);
  useEffect(() => { void load(); }, [load]);
  const add = async (e: FormEvent) => {
    e.preventDefault(); setErr(null);
    try { await api("PUT", "/platform/staff", { email, role }); notify(`${email} is now ${d?.roles.find((r) => r.id === role)?.label}.`); setEmail(""); await load(); } catch (x) { setErr(errOf(x)); }
  };
  const label = (id: string) => d?.roles.find((r) => r.id === id)?.label ?? id;
  return (
    <div className="grid gap-4 mt-4">
      <p className="text-[14px] muted m-0 max-w-[820px]">Each platform role opens only its own part of Super Admin. Everyone here needs two-step sign-in, and every action is in the audit log. Super admins listed in the server&apos;s PLATFORM_ADMIN_EMAILS setting can only be changed there.</p>
      {canEdit && (
        <form onSubmit={add} className="glass p-3 flex gap-2 flex-wrap" style={{ borderRadius: 18 }} aria-label="Add to the platform team">
          <label htmlFor="staff-email" className="sr-only">Email</label>
          <input id="staff-email" className="input flex-1 min-w-[220px]" type="email" placeholder="colleague@frequentresearch.com" value={email} onChange={(e) => setEmail(e.target.value)} />
          <label htmlFor="staff-role" className="sr-only">Platform role</label>
          <select id="staff-role" className="input w-auto" value={role} onChange={(e) => setRole(e.target.value)}>{d?.roles.map((r) => <option key={r.id} value={r.id}>{r.label}</option>)}</select>
          <button className="btn btn-primary" disabled={!email.trim()}><Plus size={16} /> Add or change</button>
        </form>
      )}
      {err && <div role="alert" className="tone-danger">{err}</div>}
      <section className="glass p-2 scroll-x" aria-label="Platform team">
        <table className="w-full text-[14px] border-collapse min-w-[640px]">
          <thead><tr className="text-left muted text-[13px]"><th className="p-3 font-semibold">Person</th><th className="p-3 font-semibold">Platform role</th><th className="p-3 font-semibold">MFA</th><th className="p-3" /></tr></thead>
          <tbody>{d?.staff.map((s) => (
            <tr key={s.email} className="border-t border-[var(--border)]">
              <td className="p-3"><b>{s.name ?? "Not signed up yet"}</b><div className="text-[12px] muted">{s.email}</div></td>
              <td className="p-3"><span className="chip" style={{ borderColor: ROLE_TONES[s.role], color: ROLE_TONES[s.role] }}>{label(s.role)}</span>{s.bootstrap && <span className="chip ml-2">From server settings</span>}</td>
              <td className="p-3">{s.mfa ? <span className="tone-ok">On</span> : <span className="tone-warn">Off: can&apos;t act until it&apos;s on</span>}</td>
              <td className="p-3 text-right">{canEdit && !s.bootstrap && s.id && <button className="btn btn-sm" onClick={async () => { try { await api("DELETE", `/platform/staff/${s.id}`); notify(`${s.email} removed from the platform team.`); await load(); } catch (x) { setErr(errOf(x)); } }}><Trash2 size={14} /> Remove</button>}</td>
            </tr>
          ))}</tbody>
        </table>
      </section>
      <div className="grid gap-2" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(250px, 1fr))" }}>
        {d?.roles.map((r) => (
          <div key={r.id} className="glass p-3 grid gap-1" style={{ borderRadius: 16, borderColor: ROLE_TONES[r.id] }}>
            <b style={{ color: ROLE_TONES[r.id] }}>{r.label}</b><span className="text-[13px] muted">{r.description}</span>
            <ul className="text-[12px] m-0 pl-4">{r.permissions.map((p) => <li key={p}>{d.permissions[p]}</li>)}</ul>
          </div>
        ))}
      </div>
    </div>
  );
}

const FEATURES: [Feature, string][] = [["transactional", "App sending"], ["campaigns", "Campaigns"], ["automation", "Automation"], ["sharedInboxes", "Shared inboxes"], ["templates", "Template Studio"], ["deliveryReports", "Delivery reports"], ["ai", "AI assistant"], ["sso", "Single sign-on"]];
const ALL_ON = Object.fromEntries(FEATURES.map(([k]) => [k, true])) as Record<Feature, boolean>;
/** Rupee and US$ totals side by side: "₹1,245 + US$59.88". */
const both = (inrPaise: number, usdCents = 0) => (usdCents ? (inrPaise ? `${inr(inrPaise)} + ${money(usdCents, "USD")}` : money(usdCents, "USD")) : inr(inrPaise));
const num = (n: number | null) => (n === null ? "" : String(n));
const numOut = (s: string) => (s.trim() === "" ? null : Math.round(Number(s)));
const rupeesIn = (p: number | null) => (p === null ? "" : String(p / 100));
const paiseOut = (s: string) => (s.trim() === "" ? null : Math.round(Number(s) * 100));

/** A colourful on/off switch. */
export function Toggle({ on, onChange, label, small, disabled }: { on: boolean; onChange: (v: boolean) => void; label: string; small?: boolean; disabled?: boolean }) {
  return <button type="button" role="switch" aria-checked={on} aria-label={label} title={label} disabled={disabled} className={`sm-switch${small ? " sm-switch-sm" : ""}`} onClick={() => onChange(!on)} />;
}

function Prices() {
  const [plans, setPlans] = useState<PlanRow[] | null>(null);
  const [adding, setAdding] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { api<PlanRow[]>("GET", "/platform/plans").then(setPlans).catch((e) => setErr(errOf(e))); }, []);
  const blank: PlanRow = { id: "", name: "", description: null, active: true, sort: 0, price_paise: 0, reseller_price_paise: null, price_usd_cents: null, reseller_price_usd_cents: null, monthly_price_paise: null, monthly_price_usd_cents: null, sends_per_seat: null, ai_actions_per_seat: null, min_seats: 1, sso_enforce: false, report_days: null, price_confirmed: true, mailbox_quota_mb: 10240, included_sends: 0, features: { ...ALL_ON }, subscribers: 0, trial_plan: false, self_serve: true };
  return (
    <div className="grid gap-4 mt-4">
      <div className="flex flex-wrap items-start gap-3">
        <p className="text-[14px] muted m-0 max-w-[820px] flex-1">Add plans, change their prices and limits, and switch features on or off in each plan. New prices apply at once to new choices, and to existing customers from their next renewal; invoices already issued don't change. A retired plan stays with the customers on it, but nobody new can choose it.</p>
        {!adding && <button className="btn btn-primary" onClick={() => setAdding(true)}><Plus size={16} /> New plan</button>}
      </div>
      {err && <div role="alert" className="tone-danger">{err}</div>}
      <div className="grid gap-4 lg:grid-cols-2 2xl:grid-cols-3">
        {adding && <PlanEditor key="new" p={blank} isNew onSaved={(x) => { setPlans(x); setAdding(false); }} onCancel={() => setAdding(false)} />}
        {plans?.map((p) => <PlanEditor key={p.id} p={p} onSaved={setPlans} />)}
      </div>
      <AddonPrices />
    </div>
  );
}

interface AddonPrice { kind: "sends" | "storage" | "ip" | "ai"; name: string; unit: string; per_seat: boolean; price_paise: number; price_usd_cents: number; plans: string[] | null; max_quantity: number; active: boolean }
interface IpRequest { org_id: string; org_name: string; quantity: number; assigned: string[]; updated_at: string }
const ADDON_TINT: Record<AddonPrice["kind"], [string, string]> = { sends: ["#315CF5", "#00CFE8"], storage: ["#00CFA6", "#00CFE8"], ip: ["#875CFF", "#FF7185"], ai: ["#E7C58B", "#FF7185"] };

/** Add-on prices (per month, ₹ and US$), and the dedicated IPs the hosting team has to set up. */
function AddonPrices() {
  const [d, setD] = useState<{ prices: AddonPrice[]; ips: IpRequest[] } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { api<{ prices: AddonPrice[]; ips: IpRequest[] }>("GET", "/platform/addons").then(setD).catch((e) => setErr(errOf(e))); }, []);
  return (
    <section className="grid gap-3" aria-label="Add-on prices">
      <b className="text-[20px] mt-2">Add-ons</b>
      <p className="text-[14px] muted m-0 max-w-[820px]">What customers can add to a paid plan. Prices are per month; a change applies to new purchases and to existing ones from their next renewal. Switch one off to stop selling it; customers who have it keep it.</p>
      {err && <div role="alert" className="tone-danger">{err}</div>}
      <div className="grid gap-3 md:grid-cols-2 2xl:grid-cols-4">{d?.prices.map((x) => <AddonEditor key={x.kind} x={x} onSaved={setD} />)}</div>
      {d && d.ips.length > 0 && <IpAssignments ips={d.ips} onSaved={setD} />}
    </section>
  );
}

function AddonEditor({ x, onSaved }: { x: AddonPrice; onSaved: (d: { prices: AddonPrice[]; ips: IpRequest[] }) => void }) {
  const { notify } = useStore();
  const [f, setF] = useState({ price: rupeesIn(x.price_paise), usd: rupeesIn(x.price_usd_cents), max: String(x.max_quantity), active: x.active });
  const [err, setErr] = useState<string | null>(null);
  const [c1, c2] = ADDON_TINT[x.kind];
  const save = async (e: FormEvent) => {
    e.preventDefault();
    try { onSaved(await api("PUT", `/platform/addons/${x.kind}`, { pricePaise: paiseOut(f.price) ?? 0, priceUsdCents: paiseOut(f.usd) ?? 0, maxQuantity: Math.max(1, Number(f.max) || 1), active: f.active })); setErr(null); notify(`${x.name} saved.`); } catch (e2) { setErr(errOf(e2)); }
  };
  return (
    <form className="rounded-[18px] p-4 grid gap-3 content-start" style={{ background: `linear-gradient(135deg, ${c1}22, ${c2}12)`, border: `1px solid ${c1}55` }} onSubmit={save} aria-label={`${x.name} add-on`}>
      <div className="flex items-center gap-2"><div className="grid flex-1"><b>{x.name}</b><span className="text-[12px] muted">{x.unit}{x.plans ? ` · ${x.plans.map((y) => y[0].toUpperCase() + y.slice(1)).join(" and ")} only` : ""}</span></div><Toggle small on={f.active} label={f.active ? `Stop selling ${x.name}` : `Sell ${x.name}`} onChange={(v) => setF({ ...f, active: v })} /></div>
      <div className="grid grid-cols-2 gap-2">
        <div className="field"><label htmlFor={`ap-${x.kind}`}>India (₹ a month{x.per_seat ? " per user" : ""})</label><input id={`ap-${x.kind}`} type="number" min={0} step="0.01" className="input" value={f.price} onChange={(e) => setF({ ...f, price: e.target.value })} required /></div>
        <div className="field"><label htmlFor={`au-${x.kind}`}>Worldwide (US$)</label><input id={`au-${x.kind}`} type="number" min={0} step="0.01" className="input" value={f.usd} onChange={(e) => setF({ ...f, usd: e.target.value })} required /></div>
        <div className="field col-span-2"><label htmlFor={`am-${x.kind}`}>Most one organisation can buy</label><input id={`am-${x.kind}`} type="number" min={1} className="input" value={f.max} onChange={(e) => setF({ ...f, max: e.target.value })} /></div>
      </div>
      {err && <div role="alert" className="tone-danger text-[13px]">{err}</div>}
      <button className="btn btn-primary btn-sm justify-self-start" aria-label={`Save ${x.name}`}>Save</button>
    </form>
  );
}

function IpAssignments({ ips, onSaved }: { ips: IpRequest[]; onSaved: (d: { prices: AddonPrice[]; ips: IpRequest[] }) => void }) {
  const { notify } = useStore();
  const [text, setText] = useState<Record<string, string>>(Object.fromEntries(ips.map((r) => [r.org_id, r.assigned.join(", ")])));
  const [err, setErr] = useState<string | null>(null);
  const save = async (r: IpRequest) => {
    const list = (text[r.org_id] ?? "").split(/[\s,]+/).filter(Boolean);
    try { onSaved(await api("PUT", `/platform/orgs/${r.org_id}/ips`, { ips: list })); setErr(null); notify(`IPs saved for ${r.org_name}.`); } catch (e) { setErr(errOf(e)); }
  };
  return (
    <section className="glass p-4 grid gap-2" aria-label="Dedicated IPs">
      <b>Dedicated IPs bought</b>
      <span className="text-[13px] muted">Set up the IP on the mail servers, then record it here so the customer sees it.</span>
      {err && <div role="alert" className="tone-danger text-[13px]">{err}</div>}
      {ips.map((r) => (
        <div key={r.org_id} className="flex flex-wrap items-center gap-2 border-t border-[var(--border)] pt-2">
          <span className="min-w-[180px] flex-1"><b>{r.org_name}</b> <span className={`chip ${r.assigned.length >= r.quantity ? "tone-ok" : "tone-warn"}`}><span className="dot" />{r.assigned.length} of {r.quantity} set up</span></span>
          <input className="input mono w-[280px]" aria-label={`IP addresses for ${r.org_name}`} placeholder="203.0.113.10" value={text[r.org_id] ?? ""} onChange={(e) => setText({ ...text, [r.org_id]: e.target.value })} />
          <button className="btn btn-sm" onClick={() => void save(r)}>Save</button>
        </div>
      ))}
    </section>
  );
}

function PlanEditor({ p, isNew, onSaved, onCancel }: { p: PlanRow; isNew?: boolean; onSaved: (x: PlanRow[]) => void; onCancel?: () => void }) {
  const { notify } = useStore();
  const [f, setF] = useState({ id: p.id, name: p.name, description: p.description ?? "", active: p.active, agreement: p.price_paise === null, price: rupeesIn(p.price_paise), reseller: rupeesIn(p.reseller_price_paise), usd: rupeesIn(p.price_usd_cents), resellerUsd: rupeesIn(p.reseller_price_usd_cents), monthly: rupeesIn(p.monthly_price_paise), monthlyUsd: rupeesIn(p.monthly_price_usd_cents), perSeat: num(p.sends_per_seat), ai: num(p.ai_actions_per_seat), minSeats: String(p.min_seats), ssoEnforce: p.sso_enforce, reportDays: num(p.report_days), confirmed: p.price_confirmed, quotaGb: String(p.mailbox_quota_mb / 1024), sends: p.included_sends === null ? "" : String(p.included_sends), features: { ...ALL_ON, ...p.features } });
  const [err, setErr] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const on = Object.values(f.features).filter(Boolean).length;
  const save = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true);
    const body = { name: f.name, description: f.description.trim() || null, active: f.active, pricePaise: f.agreement ? null : paiseOut(f.price), resellerPricePaise: paiseOut(f.reseller), priceUsdCents: f.agreement ? null : paiseOut(f.usd), resellerPriceUsdCents: paiseOut(f.resellerUsd),
      monthlyPricePaise: f.agreement ? null : paiseOut(f.monthly), monthlyPriceUsdCents: f.agreement ? null : paiseOut(f.monthlyUsd), sendsPerSeat: numOut(f.perSeat), aiActionsPerSeat: numOut(f.ai),
      minSeats: Math.max(1, Number(f.minSeats) || 1), ssoEnforce: f.ssoEnforce, reportDays: numOut(f.reportDays), priceConfirmed: f.agreement ? true : f.confirmed, mailboxQuotaMb: Math.round(Number(f.quotaGb) * 1024), includedSends: f.sends.trim() === "" ? null : Number(f.sends), features: f.features };
    try {
      onSaved(isNew ? await api<PlanRow[]>("POST", "/platform/plans", { ...body, id: f.id }) : await api<PlanRow[]>("PUT", `/platform/plans/${p.id}`, body));
      setErr(null); notify(`${f.name} ${isNew ? "created" : "saved"}.`);
    } catch (e2) { setErr(e2 as ApiError); } finally { setBusy(false); }
  };
  const remove = async () => {
    setBusy(true);
    try { onSaved(await api<PlanRow[]>("DELETE", `/platform/plans/${p.id}`)); notify(`${p.name} deleted.`); } catch (e2) { setErr(e2 as ApiError); setConfirmDelete(false); } finally { setBusy(false); }
  };
  const fieldErr = (k: string) => err?.field(k) && <span className="text-[12px] tone-danger">{err.field(k)}</span>;
  const k = isNew ? "new" : p.id;
  return (
    <form className="glass p-5 grid gap-3 content-start" onSubmit={save} aria-label={isNew ? "New plan" : `${p.name} plan`} style={f.active ? undefined : { opacity: 0.85 }}>
      <div className="flex items-center gap-2 flex-wrap">
        <b className="text-[18px] flex-1">{isNew ? "New plan" : p.name}</b>
        {!isNew && <span className="chip">{p.subscribers} using it</span>}
        {p.trial_plan && <span className="chip tone-info">Trial plan</span>}
        <span className={`chip ${f.active ? "tone-ok" : "tone-danger"}`}><span className="dot" />{f.active ? "Offered" : "Retired"}</span>
        <Toggle on={f.active} label={f.active ? "Retire this plan" : "Offer this plan again"} disabled={p.trial_plan} onChange={(v) => setF({ ...f, active: v })} />
      </div>
      <div className="grid grid-cols-2 gap-3">
        {isNew && <div className="field"><label htmlFor={`pi-${k}`}>Plan ID</label><input id={`pi-${k}`} className="input" value={f.id} onChange={(e) => setF({ ...f, id: e.target.value.toLowerCase() })} placeholder="growth" required pattern="[a-z][a-z0-9\-]{1,39}" />{fieldErr("id")}</div>}
        <div className={`field ${isNew ? "" : "col-span-2"}`}><label htmlFor={`pn-${k}`}>Name</label><input id={`pn-${k}`} className="input" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} required maxLength={60} /></div>
      </div>
      <div className="field"><label htmlFor={`pd-${k}`}>Short description</label><input id={`pd-${k}`} className="input" value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} maxLength={300} placeholder="Who it's for" /></div>
      <label className="flex items-center gap-3 text-[14px]"><Toggle small on={f.agreement} label="Priced per agreement" onChange={(v) => setF({ ...f, agreement: v })} />Priced per agreement (no list price; set on an organisation)</label>
      <label className="flex items-center gap-3 text-[14px]"><Toggle small on={f.ssoEnforce} label={`Require single sign-on in ${f.name || "this plan"}`} onChange={(v) => setF({ ...f, ssoEnforce: v })} />Owners can make single sign-on the only way in</label>
      <div className="grid grid-cols-2 gap-3">
        {!f.agreement && <div className="field"><label htmlFor={`pp-${k}`}>India list price (₹ per user a month)</label><input id={`pp-${k}`} type="number" min={0} step="0.01" className="input" value={f.price} onChange={(e) => setF({ ...f, price: e.target.value })} required />{fieldErr("pricePaise")}</div>}
        <div className="field"><label htmlFor={`pr-${k}`}>India reseller price (₹)</label><input id={`pr-${k}`} type="number" min={0} step="0.01" className="input" value={f.reseller} onChange={(e) => setF({ ...f, reseller: e.target.value })} placeholder="Not resold" />{fieldErr("resellerPricePaise")}</div>
        {!f.agreement && <div className="field"><label htmlFor={`pu-${k}`}>Worldwide list price (US$ per user a month)</label><input id={`pu-${k}`} type="number" min={0} step="0.01" className="input" value={f.usd} onChange={(e) => setF({ ...f, usd: e.target.value })} required />{fieldErr("priceUsdCents")}</div>}
        <div className="field"><label htmlFor={`pru-${k}`}>Worldwide reseller price (US$)</label><input id={`pru-${k}`} type="number" min={0} step="0.01" className="input" value={f.resellerUsd} onChange={(e) => setF({ ...f, resellerUsd: e.target.value })} placeholder="Not resold" />{fieldErr("resellerPriceUsdCents")}</div>
        {!f.agreement && <div className="field"><label htmlFor={`pm-${k}`}>India monthly price (₹, about 20% more)</label><input id={`pm-${k}`} type="number" min={0} step="0.01" className="input" value={f.monthly} onChange={(e) => setF({ ...f, monthly: e.target.value })} placeholder="Same as yearly" /></div>}
        {!f.agreement && <div className="field"><label htmlFor={`pmu-${k}`}>Worldwide monthly price (US$)</label><input id={`pmu-${k}`} type="number" min={0} step="0.01" className="input" value={f.monthlyUsd} onChange={(e) => setF({ ...f, monthlyUsd: e.target.value })} placeholder="Same as yearly" /></div>}
        <div className="field"><label htmlFor={`pq-${k}`}>Mailbox size (GB)</label><input id={`pq-${k}`} type="number" min={0.25} step="0.25" className="input" value={f.quotaGb} onChange={(e) => setF({ ...f, quotaGb: e.target.value })} /></div>
        <div className="field"><label htmlFor={`ps-${k}`}>App/campaign emails a month (at least)</label><input id={`ps-${k}`} type="number" min={0} className="input" value={f.sends} onChange={(e) => setF({ ...f, sends: e.target.value })} placeholder="No cap" /></div>
        <div className="field"><label htmlFor={`pss-${k}`}>Emails per user a month</label><input id={`pss-${k}`} type="number" min={0} className="input" value={f.perSeat} onChange={(e) => setF({ ...f, perSeat: e.target.value })} placeholder="Fixed amount above" /></div>
        <div className="field"><label htmlFor={`pa-${k}`}>AI actions per user a month</label><input id={`pa-${k}`} type="number" min={0} className="input" value={f.ai} onChange={(e) => setF({ ...f, ai: e.target.value })} placeholder="Server limit" /></div>
        <div className="field"><label htmlFor={`pmin-${k}`}>Minimum users</label><input id={`pmin-${k}`} type="number" min={1} className="input" value={f.minSeats} onChange={(e) => setF({ ...f, minSeats: e.target.value })} /></div>
        <div className="field"><label htmlFor={`prd-${k}`}>Report history (days)</label><input id={`prd-${k}`} type="number" min={1} className="input" value={f.reportDays} onChange={(e) => setF({ ...f, reportDays: e.target.value })} placeholder="No limit" /></div>
      </div>
      <fieldset className="grid gap-2 border-0 p-0 m-0">
        <legend className="text-[13px] muted mb-2">Features in this plan ({on} of {FEATURES.length})</legend>
        <div className="grid sm:grid-cols-2 gap-2">
          {FEATURES.map(([fk, l]) => (
            <label key={fk} className="flex items-center gap-3 text-[14px] rounded-xl px-3 py-2" style={{ background: "var(--surface)", border: "1px solid var(--border)" }}>
              <Toggle small on={f.features[fk]} label={`${l} in ${f.name || "this plan"}`} onChange={(v) => setF({ ...f, features: { ...f.features, [fk]: v } })} />{l}
            </label>
          ))}
        </div>
      </fieldset>
      {!f.agreement && <label className="flex items-center gap-3 text-[14px]"><Toggle small on={!f.confirmed} label="Price to be confirmed" onChange={(v) => setF({ ...f, confirmed: !v })} />Price to be confirmed (shown as a placeholder)</label>}
      {err && !err.fields.length && <div role="alert" className="tone-danger text-[14px]">{err.message}</div>}
      <div className="flex flex-wrap items-center gap-2">
        <button className="btn btn-primary" disabled={busy}>{isNew ? "Create plan" : `Save ${p.name}`}</button>
        {isNew && <button type="button" className="btn btn-ghost" onClick={onCancel}>Cancel</button>}
        {!isNew && !p.trial_plan && p.subscribers === 0 && !confirmDelete && <button type="button" className="btn btn-ghost tone-danger ml-auto" onClick={() => setConfirmDelete(true)}><Trash2 size={15} /> Delete</button>}
        {confirmDelete && <span className="ml-auto flex items-center gap-2 text-[14px]">Delete {p.name}?<button type="button" className="btn tone-danger" disabled={busy} onClick={() => void remove()}>Delete</button><button type="button" className="btn btn-ghost" onClick={() => setConfirmDelete(false)}>Keep</button></span>}
      </div>
    </form>
  );
}

interface FeatureSwitch { key: string; name: string; description: string; group: string; planFeature: boolean; enabled: boolean; updatedAt: string | null; updatedBy: string | null }
const FEATURE_LOOK: Record<string, [LucideIcon, string, string]> = {
  transactional: [Send, "#315CF5", "#00CFE8"], campaigns: [Megaphone, "#FF7185", "#875CFF"], automation: [Workflow, "#875CFF", "#315CF5"],
  templates: [LayoutTemplate, "#00CFE8", "#00CFA6"], deliveryReports: [BarChart3, "#E7C58B", "#FF7185"], sharedInboxes: [Users, "#00CFA6", "#315CF5"],
  ai: [Sparkles, "#875CFF", "#FF7185"], webmail: [Mail, "#315CF5", "#875CFF"], sso: [KeyRound, "#00CFE8", "#315CF5"],
  passkeys: [Fingerprint, "#00CFA6", "#00CFE8"], newOrganisations: [Building2, "#E7C58B", "#00CFA6"], resellers: [Handshake, "#FF7185", "#E7C58B"],
};
const GROUPS = ["Sending", "Workspace", "Sign-in", "Business"];

/** Platform-wide switches: off stops a feature for every organisation at once. */
function Features() {
  const { notify } = useStore();
  const [list, setList] = useState<FeatureSwitch[] | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { api<FeatureSwitch[]>("GET", "/platform/features").then(setList).catch((e) => setErr(errOf(e))); }, []);
  const set = async (f: FeatureSwitch, enabled: boolean) => {
    setBusy(f.key); setPending(null);
    try { setList(await api<FeatureSwitch[]>("PUT", `/platform/features/${f.key}`, { enabled })); setErr(null); notify(`${f.name} switched ${enabled ? "on" : "off"} for everyone.`); }
    catch (e) { setErr(errOf(e)); } finally { setBusy(null); }
  };
  if (!list) return err ? <div role="alert" className="tone-danger mt-4">{err}</div> : <p className="muted mt-4">Loading…</p>;
  const onCount = list.filter((f) => f.enabled).length;
  return (
    <div className="grid gap-4 mt-4">
      <div className="flex flex-wrap items-center gap-3">
        <p className="text-[14px] muted m-0 max-w-[760px] flex-1">Switch a feature off to stop it for every organisation at once, for example during an incident or maintenance. Switching it on brings everything back as it was. Plans decide who gets each feature; these switches sit above every plan.</p>
        <span className={`chip ${onCount === list.length ? "tone-ok" : "tone-warn"}`}><span className="dot" />{onCount} of {list.length} on</span>
      </div>
      {err && <div role="alert" className="tone-danger">{err}</div>}
      {GROUPS.map((g) => (
        <Panel key={g} title={g}>
          <div className="grid gap-2 lg:grid-cols-2">
            {list.filter((f) => f.group === g).map((f) => {
              const [Icon, c1, c2] = FEATURE_LOOK[f.key] ?? [Sparkles, "#315CF5", "#00CFE8"];
              return (
                <div key={f.key} className="feature-row" data-on={f.enabled}>
                  <span className="dim-icon" style={{ "--c1": c1, "--c2": c2, width: 42, height: 42 } as React.CSSProperties}><Icon size={20} /></span>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap"><b className="text-[15px]">{f.name}</b><span className={`chip ${f.enabled ? "tone-ok" : "tone-danger"}`}><span className="dot" />{f.enabled ? "On for everyone" : "Off for everyone"}</span></div>
                    <div className="text-[13px] muted mt-0.5">{f.description}</div>
                    {f.updatedAt && <div className="text-[12px] faint mt-0.5">Last changed {when(f.updatedAt)}{f.updatedBy ? ` by ${f.updatedBy}` : ""}</div>}
                    {pending === f.key && (
                      <div className="flex items-center gap-2 mt-2 text-[13px]" role="alert">
                        <span className="tone-danger">Turn {f.name} off for every organisation?</span>
                        <button className="btn tone-danger" onClick={() => void set(f, false)}>Turn off</button>
                        <button className="btn btn-ghost" onClick={() => setPending(null)}>Cancel</button>
                      </div>
                    )}
                  </div>
                  <Toggle on={f.enabled} disabled={busy === f.key} label={`${f.name}: ${f.enabled ? "on" : "off"}`} onChange={(v) => (v ? void set(f, true) : setPending(f.key))} />
                </div>
              );
            })}
          </div>
        </Panel>
      ))}
    </div>
  );
}

interface Claim { id: string; method: "upi" | "bank_transfer"; status: string; currency: string; amount_paise: number; reference: string; note: string | null; reject_reason: string | null; created_at: string; decided_at: string | null; number: string; invoice_status: string; total_paise: number; org_name: string; claimed_by: string | null }

/** UPI and bank transfers customers say they've made: check each against the bank statement, then confirm or reject. */
function Payments() {
  const { notify } = useStore();
  const [status, setStatus] = useState<"claimed" | "confirmed" | "rejected">("claimed");
  const [rows, setRows] = useState<Claim[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(async () => { try { setRows(await api("GET", `/platform/payments?status=${status}`)); setErr(null); } catch (e) { setErr(errOf(e)); } }, [status]);
  useEffect(() => { void load(); }, [load]);
  const decide = async (c: Claim, confirm: boolean) => {
    let reason: string | null = null;
    if (!confirm) { reason = window.prompt(`Reject ${c.reference} for ${c.number}? Say why; the customer sees this.`); if (!reason) return; }
    try { await api("POST", `/platform/payments/${c.id}/decision`, confirm ? { confirm: true } : { confirm: false, reason }); notify(confirm ? `${c.number} is paid.` : `Payment reference ${c.reference} rejected.`); await load(); } catch (e) { setErr(errOf(e)); }
  };
  return (
    <div className="grid gap-3 mt-4">
      <p className="text-[14px] muted m-0">Customers who paid by UPI or bank transfer entered these references. Confirm one only once the money shows in SampMail's bank account with the same reference and amount. Online payments are confirmed by Razorpay and don't appear here.</p>
      <div className="flex gap-2" role="group" aria-label="Show">{(["claimed", "confirmed", "rejected"] as const).map((s) => <button key={s} className={`btn btn-sm ${status === s ? "btn-primary" : ""}`} aria-pressed={status === s} onClick={() => setStatus(s)}>{({ claimed: "Waiting", confirmed: "Confirmed", rejected: "Rejected" })[s]}</button>)}</div>
      {err && <div role="alert" className="tone-danger">{err}</div>}
      <section className="glass p-2 scroll-x" aria-label="Payments">
        {rows && rows.length === 0 ? <p className="muted p-4 m-0">{status === "claimed" ? "Nothing waiting." : "None yet."}</p> : (
          <table className="w-full text-[14px] border-collapse min-w-[860px]">
            <thead><tr className="text-left muted text-[13px]"><th className="p-3 font-semibold">Entered</th><th className="p-3 font-semibold">Customer</th><th className="p-3 font-semibold">Invoice</th><th className="p-3 font-semibold">How</th><th className="p-3 font-semibold">Reference</th><th className="p-3 font-semibold text-right">Amount</th><th className="p-3" /></tr></thead>
            <tbody>{rows?.map((c) => (
              <tr key={c.id} className="border-t border-[var(--border)]">
                <td className="p-3">{day(c.created_at)}</td>
                <td className="p-3">{c.org_name}<div className="text-[12px] muted">{c.claimed_by}</div></td>
                <td className="p-3 mono">{c.number}</td>
                <td className="p-3">{c.method === "upi" ? "UPI" : "Bank transfer"}{c.note && <div className="text-[12px] muted">{c.note}</div>}</td>
                <td className="p-3 mono">{c.reference}</td>
                <td className="p-3 text-right font-semibold">{money(c.amount_paise, c.currency)}</td>
                <td className="p-3 whitespace-nowrap text-right">{c.status === "claimed"
                  ? <><button className="btn btn-sm btn-primary" aria-label={`Confirm ${c.reference}`} onClick={() => void decide(c, true)}>Money arrived</button> <button className="btn btn-sm" aria-label={`Reject ${c.reference}`} onClick={() => void decide(c, false)}>Reject</button></>
                  : c.reject_reason ? <span className="text-[13px] muted">{c.reject_reason}</span> : <span className="chip tone-ok">Confirmed</span>}</td>
              </tr>
            ))}</tbody>
          </table>
        )}
      </section>
    </div>
  );
}

function Invoices() {
  const { notify } = useStore();
  const [rows, setRows] = useState<{ id: string; number: string; currency: string; total_paise: number; issued_at: string; due_at: string; org_name: string; buyer: string }[] | null>(null);
  const [ref, setRef] = useState<Record<string, string>>({});
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(async () => { try { setRows(await api("GET", "/platform/invoices")); } catch (e) { setErr(errOf(e)); } }, []);
  useEffect(() => { void load(); }, [load]);
  const paid = async (id: string, number: string) => {
    try { await api("POST", `/platform/invoices/${id}/paid`, { reference: ref[id] ?? "" }); notify(`${number} recorded as paid.`); setErr(null); await load(); } catch (e) { setErr(errOf(e)); }
  };
  const cancel = async (id: string, number: string) => {
    const reason = window.prompt(`Cancel ${number}? Give a reason (it's shown on the invoice).`);
    if (!reason) return;
    try { await api("POST", `/platform/invoices/${id}/void`, { reason }); notify(`${number} cancelled.`); await load(); } catch (e) { setErr(errOf(e)); }
  };
  return (
    <div className="grid gap-3 mt-4">
      <p className="text-[14px] muted m-0">Record a payment that arrived without the customer entering it (say, a cheque or a transfer they emailed about), with its reference. Paying an overdue invoice brings the organisation back to active.</p>
      {err && <div role="alert" className="tone-danger">{err}</div>}
      <section className="glass p-2 scroll-x" aria-label="Unpaid invoices">
        {rows && rows.length === 0 ? <p className="muted p-4 m-0">No unpaid invoices.</p> : (
          <table className="w-full text-[14px] border-collapse min-w-[860px]">
            <thead><tr className="text-left muted text-[13px]"><th className="p-3 font-semibold">Invoice</th><th className="p-3 font-semibold">Customer</th><th className="p-3 font-semibold text-right">Total</th><th className="p-3 font-semibold">Due</th><th className="p-3 font-semibold">Bank reference (UTR)</th><th className="p-3" /></tr></thead>
            <tbody>{rows?.map((r) => {
              const late = new Date(r.due_at) < new Date();
              return (
                <tr key={r.id} className="border-t border-[var(--border)]">
                  <td className="p-3 mono">{r.number}</td><td className="p-3">{r.buyer}<div className="text-[12px] muted">{r.org_name}</div></td>
                  <td className="p-3 text-right font-semibold">{money(r.total_paise, r.currency)}</td>
                  <td className={`p-3 ${late ? "tone-danger" : ""}`}>{day(r.due_at)}{late ? " (overdue)" : ""}</td>
                  <td className="p-3"><input className="input h-8 w-[180px]" aria-label={`Reference for ${r.number}`} value={ref[r.id] ?? ""} onChange={(e) => setRef({ ...ref, [r.id]: e.target.value })} /></td>
                  <td className="p-3 whitespace-nowrap text-right"><button className="btn btn-sm btn-primary" disabled={(ref[r.id] ?? "").trim().length < 3} onClick={() => void paid(r.id, r.number)}>Record payment</button> <button className="btn btn-sm" onClick={() => void cancel(r.id, r.number)}>Cancel invoice</button></td>
                </tr>
              );
            })}</tbody>
          </table>
        )}
      </section>
    </div>
  );
}

function Resellers({ onChange }: { onChange: () => Promise<void> }) {
  const { notify } = useStore();
  const [rows, setRows] = useState<{ org_id: string; org_name: string; status: string; brand_name: string; support_email: string; portal_host: string | null; applied_at: string; clients: number; min_seats: number; client_seats: number }[] | null>(null);
  const [mins, setMins] = useState<Record<string, string>>({});
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(async () => { try { setRows(await api("GET", "/platform/resellers")); } catch (e) { setErr(errOf(e)); } }, []);
  useEffect(() => { void load(); }, [load]);
  const decide = async (id: string, status: "active" | "suspended", name: string) => {
    if (status === "suspended" && !window.confirm(`Suspend ${name}? Their clients' sending stops too.`)) return;
    try { await api("POST", `/platform/resellers/${id}/status`, { status }); notify(status === "active" ? `${name} approved.` : `${name} suspended.`); await load(); await onChange(); } catch (e) { setErr(errOf(e)); }
  };
  const setMinimum = async (id: string, name: string) => {
    try { await api("PUT", `/platform/resellers/${id}/minimum`, { minSeats: Math.max(0, Number(mins[id]) || 0) }); notify(`Minimum saved for ${name}.`); setMins({ ...mins, [id]: undefined as unknown as string }); await load(); } catch (e) { setErr(errOf(e)); }
  };
  return (
    <div className="grid gap-3 mt-4">
      {err && <div role="alert" className="tone-danger">{err}</div>}
      <p className="text-[14px] muted m-0 max-w-[820px]">A reseller gets wholesale prices while its active clients hold at least its minimum seats in total; below that, client seats are invoiced at list price.</p>
      <section className="glass p-2 scroll-x" aria-label="Resellers">
        {rows && rows.length === 0 ? <p className="muted p-4 m-0">No reseller applications yet.</p> : (
          <table className="w-full text-[14px] border-collapse min-w-[960px]">
            <thead><tr className="text-left muted text-[13px]"><th className="p-3 font-semibold">Brand</th><th className="p-3 font-semibold">Organisation</th><th className="p-3 font-semibold">Web address</th><th className="p-3 font-semibold text-right">Clients</th><th className="p-3 font-semibold">Seats / minimum</th><th className="p-3 font-semibold">Applied</th><th className="p-3 font-semibold">Status</th><th className="p-3" /></tr></thead>
            <tbody>{rows?.map((r) => (
              <tr key={r.org_id} className="border-t border-[var(--border)]">
                <td className="p-3"><b>{r.brand_name}</b><div className="text-[12px] muted">{r.support_email}</div></td><td className="p-3">{r.org_name}</td>
                <td className="p-3 mono text-[13px]">{r.portal_host ?? "—"}</td><td className="p-3 text-right">{r.clients}</td>
                <td className="p-3 whitespace-nowrap"><span className={`chip ${r.client_seats >= r.min_seats ? "tone-ok" : "tone-warn"}`}>{r.client_seats} / </span> <input className="input w-[72px] inline-block" type="number" min={0} aria-label={`Minimum seats for ${r.brand_name}`} value={mins[r.org_id] ?? String(r.min_seats)} onChange={(e) => setMins({ ...mins, [r.org_id]: e.target.value })} />{mins[r.org_id] !== undefined && mins[r.org_id] !== String(r.min_seats) && <button className="btn btn-sm ml-1" onClick={() => void setMinimum(r.org_id, r.brand_name)}>Save</button>}</td>
                <td className="p-3">{day(r.applied_at)}</td>
                <td className="p-3"><span className={`chip ${r.status === "active" ? "tone-ok" : r.status === "pending" ? "tone-warn" : "tone-danger"}`}><span className="dot" />{r.status === "pending" ? "Waiting for approval" : r.status === "active" ? "Approved" : "Suspended"}</span></td>
                <td className="p-3 text-right whitespace-nowrap">{r.status !== "active" && <button className="btn btn-sm btn-primary" onClick={() => void decide(r.org_id, "active", r.brand_name)}>Approve</button>} {r.status !== "suspended" && <button className="btn btn-sm" onClick={() => void decide(r.org_id, "suspended", r.brand_name)}>Suspend</button>}</td>
              </tr>
            ))}</tbody>
          </table>
        )}
      </section>
    </div>
  );
}
