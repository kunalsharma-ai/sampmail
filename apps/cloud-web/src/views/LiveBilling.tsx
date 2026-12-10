"use client";

import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { ArrowLeft, Check, CircleAlert, FileText, Printer, RefreshCw } from "lucide-react";
import { useSession } from "@/lib/session";
import { useStore } from "@/lib/store";
import { api, ApiError, serverMeta } from "@/lib/api";
import { InfoButton } from "@/components/InfoButton";
import { approx, inr, money, type Currency, type Local, type Pricing } from "@/lib/money";
import { LiveReseller } from "./LiveReseller";
import { PayInvoice } from "./PayInvoice";

/** Live billing (SampMail Cloud): plan and usage, GST invoices, billing details. */

type Feature = "transactional" | "campaigns" | "automation" | "sharedInboxes" | "templates" | "deliveryReports" | "ai" | "sso";
interface Plan { id: string; name: string; price_paise: number | null; price_usd_cents: number | null; price_confirmed: boolean; mailbox_quota_mb: number; included_sends: number | null; features: Record<Feature, boolean>; self_serve: boolean }
interface Overview {
  subscription: { plan: string; planName: string; currency: Currency; status: "trialing" | "active" | "past_due" | "suspended" | "expired" | "cancelled"; seats: number; trialEndsAt: string | null; periodStart: string; periodEnd: string; cancelAtPeriodEnd: boolean; pendingPlan: string | null; pendingSeats: number | null; blocked: string | null };
  usage: { mailboxes: number; shared_inboxes: number; domains: number; seats: number; sends: number; includedSends: number | null };
  managedBy: { name: string; supportEmail: string } | null;
  profile: { legal_name: string; gstin: string | null; tax_id: string | null; address: string; state_code: string; country: string; email: string } | null;
  overdue: { invoices: number; totalPaise: number };
  canInvoice: boolean; exportTaxFree: boolean;
  payment: { methods: ("online" | "upi" | "bank_transfer")[]; upi: { vpa: string; payee: string } | null; bank: { payee: string; email: string; details: string | null } | null };
  change?: string; invoice?: { id: string; number: string } | null;
}
interface InvoiceRow { id: string; number: string; currency: Currency; status: "open" | "paid" | "void"; total_paise: number; issued_at: string; due_at: string; paid_at: string | null; period_start: string | null; period_end: string | null }
interface Party { legalName: string; gstin: string | null; taxId?: string | null; address: string; stateCode: string; country?: string; email: string; bankDetails?: string | null; exportLut?: string | null }
interface Invoice extends InvoiceRow { seller: Party; buyer: Party; lines: { description: string; sac: string; quantity: number; unit_paise: number; amount_paise: number }[]; subtotal_paise: number; cgst_paise: number; sgst_paise: number; igst_paise: number; payment_ref: string | null; void_reason: string | null }

const FEATURES: [Feature, string][] = [["transactional", "Sending from your apps (API and SMTP)"], ["campaigns", "Campaigns"], ["automation", "Automation"], ["sharedInboxes", "Shared inboxes"], ["templates", "Template Studio"], ["deliveryReports", "Delivery reports"], ["ai", "AI assistant"], ["sso", "Single sign-on"]];
export const STATES: [string, string][] = [["01", "Jammu and Kashmir"], ["02", "Himachal Pradesh"], ["03", "Punjab"], ["04", "Chandigarh"], ["05", "Uttarakhand"], ["06", "Haryana"], ["07", "Delhi"], ["08", "Rajasthan"], ["09", "Uttar Pradesh"], ["10", "Bihar"], ["11", "Sikkim"], ["12", "Arunachal Pradesh"], ["13", "Nagaland"], ["14", "Manipur"], ["15", "Mizoram"], ["16", "Tripura"], ["17", "Meghalaya"], ["18", "Assam"], ["19", "West Bengal"], ["20", "Jharkhand"], ["21", "Odisha"], ["22", "Chhattisgarh"], ["23", "Madhya Pradesh"], ["24", "Gujarat"], ["26", "Dadra and Nagar Haveli and Daman and Diu"], ["27", "Maharashtra"], ["29", "Karnataka"], ["30", "Goa"], ["31", "Lakshadweep"], ["32", "Kerala"], ["33", "Tamil Nadu"], ["34", "Puducherry"], ["35", "Andaman and Nicobar Islands"], ["36", "Telangana"], ["37", "Andhra Pradesh"], ["38", "Ladakh"], ["97", "Other Territory"], ["96", "Outside India"]];
const STATUS: Record<Overview["subscription"]["status"], [string, string]> = { trialing: ["Free trial", "tone-info"], active: ["Active", "tone-ok"], past_due: ["Payment overdue", "tone-warn"], suspended: ["Suspended", "tone-danger"], expired: ["Trial ended", "tone-danger"], cancelled: ["Cancelled", "tone-danger"] };
export { inr };
/** A plan's list price in the organisation's billing currency (minor units). */
const priceIn = (p: Plan, c: Currency) => (c === "USD" ? p.price_usd_cents : p.price_paise);
/** What is added on top of the price: GST in India; abroad, nothing under an export LUT, otherwise IGST. */
const taxNote = (o: Overview) => (o.subscription.currency === "INR" ? "plus 18% GST" : o.exportTaxFree ? "no Indian GST (export of services)" : "plus 18% IGST");
export const COUNTRIES: [string, string][] = (() => {
  const codes = "AE AR AT AU BD BE BG BH BR CA CH CL CN CO CY CZ DE DK EE EG ES FI FR GB GH GR HK HR HU ID IE IL IN IS IT JO JP KE KR KW LK LT LU LV MA MT MX MY NG NL NO NP NZ OM PE PH PK PL PT QA RO RS SA SE SG SI SK TH TR TW UA US VN ZA".split(" ");
  let dn: Intl.DisplayNames | null = null; try { dn = new Intl.DisplayNames(["en"], { type: "region" }); } catch { /* old browser */ }
  return codes.map((c): [string, string] => [c, dn?.of(c) ?? c]).sort((a, b) => a[1].localeCompare(b[1]));
})();
const day = (s: string) => new Date(s).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });
const errText = (e: unknown) => (e as ApiError).message ?? "Something went wrong.";

export function LiveBilling() {
  const { orgId, org } = useSession();
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [tab, setTab] = useState<"plan" | "invoices" | "details" | "reseller">("plan");
  const [o, setO] = useState<Overview | null>(null);
  const [plans, setPlans] = useState<Plan[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const canBill = ["owner", "admin", "billing"].includes(org?.role ?? "");
  const load = useCallback(async () => {
    try { const [x, p] = await Promise.all([api<Overview>("GET", `/orgs/${orgId}/billing`), api<Plan[]>("GET", "/plans")]); setO(x); setPlans(p); setErr(null); } catch (e) { setErr(errText(e)); }
  }, [orgId]);
  useEffect(() => { serverMeta().then((m) => setEnabled(m.product === "cloud")).catch(() => setEnabled(false)); }, []);
  useEffect(() => { if (enabled && canBill) void load(); }, [enabled, canBill, load]);

  const tabs: [typeof tab, string][] = [["plan", "Plan and usage"]];
  if (!o?.managedBy) tabs.push(["invoices", "Invoices"], ["details", "Billing details"]);
  if (o && !o.managedBy && ["owner", "admin"].includes(org?.role ?? "")) tabs.push(["reseller", "Reseller"]);

  if (enabled === false) return <div className="max-w-[720px] mx-auto glass p-6 mt-6 grid gap-2"><h1 className="text-[26px] font-extrabold">Billing</h1><p className="muted m-0">This is SampMail Core, run by Frequent Research for its own products, so there are no plans or invoices here.</p></div>;
  if (!canBill) return <div className="max-w-[720px] mx-auto glass p-6 mt-6 grid gap-2"><h1 className="text-[26px] font-extrabold">Billing</h1><p className="muted m-0">Only owners, admins and billing members can see the plan and invoices.</p></div>;
  return (
    <div className="max-w-[1240px] mx-auto">
      <div className="flex items-center gap-3 flex-wrap">
        <h1 className="text-[32px] font-extrabold">Billing</h1><InfoButton id="billing" /><span className="chip tone-ok"><span className="dot" /> Live</span>
        <span className="flex-1" /><button className="btn" aria-label="Refresh" onClick={() => void load()}><RefreshCw size={16} /></button>
      </div>
      <p className="muted mt-1 max-w-[780px]">Your plan, what you're using, invoices and billing details. {o?.subscription.currency === "USD" ? "You're billed in US dollars; the amount in your own currency is shown for guidance." : "Prices are in rupees; GST is added on the invoice."}</p>
      {err && <div role="alert" className="glass p-4 mt-4 tone-danger">{err}</div>}
      {o?.subscription.blocked && <div role="alert" className="glass p-4 mt-4 tone-danger flex gap-2"><CircleAlert size={18} className="shrink-0" />{o.subscription.blocked}</div>}
      {o && !o.subscription.blocked && o.overdue.invoices > 0 && <div role="alert" className="glass p-4 mt-4 tone-warn flex gap-2"><CircleAlert size={18} className="shrink-0" />{o.overdue.invoices} invoice{o.overdue.invoices === 1 ? " is" : "s are"} overdue ({money(o.overdue.totalPaise, o.subscription.currency)}). Sending stops 14 days after the due date.</div>}
      <div className="tabs mt-5" role="tablist" aria-label="Billing sections">
        {tabs.map(([k, l]) => <button key={k} role="tab" aria-selected={tab === k} className="tab" onClick={() => setTab(k)}>{l}</button>)}
      </div>
      {o && tab === "plan" && <PlanTab o={o} plans={plans} onChanged={(x) => { setO(x); if (x.invoice) setTab("invoices"); }} goDetails={() => setTab("details")} />}
      {o && tab === "invoices" && <Invoices o={o} />}
      {o && tab === "details" && <Details o={o} onSaved={setO} />}
      {o && tab === "reseller" && <LiveReseller />}
    </div>
  );
}

function Bar({ label, used, of, hint }: { label: string; used: number; of: number | null; hint?: string }) {
  const pct = of ? Math.min(100, (used / of) * 100) : 0;
  return (
    <div className="grid gap-1">
      <div className="flex justify-between text-[14px]"><span>{label}</span><b>{used.toLocaleString("en-IN")}{of !== null ? ` of ${of.toLocaleString("en-IN")}` : ""}</b></div>
      {of !== null && <div className="h-2 rounded-full" style={{ background: "var(--surface-2)" }}><div className="h-full rounded-full" style={{ width: `${pct}%`, background: pct >= 100 ? "var(--danger)" : pct >= 80 ? "var(--warn)" : "var(--ok)" }} /></div>}
      {hint && <span className="text-[12px] faint">{hint}</span>}
    </div>
  );
}

function PlanTab({ o, plans, onChanged, goDetails }: { o: Overview; plans: Plan[]; onChanged: (o: Overview) => void; goDetails: () => void }) {
  const { orgId } = useSession();
  const { notify } = useStore();
  const s = o.subscription;
  const [pick, setPick] = useState<Plan | null>(null);
  const [seats, setSeats] = useState(String(Math.max(s.seats, o.usage.mailboxes, 1)));
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const current = plans.find((p) => p.id === s.plan);
  const paid = s.status === "active" || s.status === "past_due";
  const daysLeft = s.trialEndsAt ? Math.max(0, Math.ceil((new Date(s.trialEndsAt).getTime() - Date.now()) / 86_400_000)) : 0;
  const n = Math.max(1, Number(seats) || 1);
  const cur = s.currency;
  const [local, setLocal] = useState<Local | null>(null);
  useEffect(() => { if (cur === "USD") api<Pricing>("GET", "/pricing").then((x) => setLocal(x.local)).catch(() => setLocal(null)); }, [cur]);
  const pickPrice = pick ? priceIn(pick, cur) : null;
  const monthly = pickPrice ? pickPrice * n : 0;
  const curPrice = current ? priceIn(current, cur) : null;

  const choose = async (e: FormEvent) => {
    e.preventDefault(); if (!pick) return;
    setBusy(true);
    try {
      const x = await api<Overview>("POST", `/orgs/${orgId}/billing/subscription`, { planId: pick.id, seats: n });
      setPick(null); setErr(null); onChanged(x);
      notify(x.change === "started" ? `You're on ${x.subscription.planName}. Invoice ${x.invoice?.number} is ready.` : x.change === "upgraded" ? `Changed now${x.invoice ? `; invoice ${x.invoice.number} covers the rest of this period` : ""}.` : x.change === "scheduled" ? `The change starts on ${day(s.periodEnd)}.` : "Nothing changed.");
    } catch (e2) { setErr(errText(e2)); } finally { setBusy(false); }
  };
  const cancel = async (c: boolean) => {
    if (c && !window.confirm(`Cancel at the end of this period (${day(s.periodEnd)})? Until then everything keeps working.`)) return;
    try { onChanged(await api<Overview>("POST", `/orgs/${orgId}/billing/cancel`, { cancel: c })); notify(c ? "Your plan ends with this period." : "Your plan will continue."); } catch (e) { setErr(errText(e)); }
  };

  return (
    <div className="grid gap-4 mt-4">
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <section className="glass p-5 grid gap-3 content-start" aria-label="Current plan">
          <div className="flex items-center gap-2 flex-wrap"><span className="text-[13px] muted flex-1">Current plan</span><span className={`chip ${STATUS[s.status][1]}`}><span className="dot" />{STATUS[s.status][0]}</span></div>
          <div className="display text-[28px] font-extrabold">{s.planName}{s.status === "trialing" ? " (trial)" : ""}</div>
          <div className="text-[14px] muted">
            {s.status === "trialing" ? `${daysLeft} day${daysLeft === 1 ? "" : "s"} left in your free trial (ends ${day(s.trialEndsAt!)}). Choose a plan to keep everything working.`
              : paid ? `${s.seats} seat${s.seats === 1 ? "" : "s"}${curPrice && !o.managedBy ? ` · ${money(curPrice * s.seats, cur)} a month ${taxNote(o)}` : ""} · this period ${day(s.periodStart)} to ${day(s.periodEnd)}`
              : o.managedBy ? "" : "Choose a plan below to start again."}
          </div>
          {s.pendingPlan && <div className="text-[13px] tone-warn">From {day(s.periodEnd)}: {plans.find((p) => p.id === s.pendingPlan)?.name}, {s.pendingSeats} seats.</div>}
          {s.cancelAtPeriodEnd && <div className="text-[13px] tone-warn">Ends on {day(s.periodEnd)}. <button className="btn btn-sm" onClick={() => void cancel(false)}>Keep my plan</button></div>}
          {o.managedBy && <div className="text-[14px]">Your plan is provided by <b>{o.managedBy.name}</b>. To change it or add seats, write to <a href={`mailto:${o.managedBy.supportEmail}`}>{o.managedBy.supportEmail}</a>.</div>}
          {paid && !s.cancelAtPeriodEnd && !o.managedBy && <button className="btn btn-sm justify-self-start" onClick={() => void cancel(true)}>Cancel at period end</button>}
        </section>
        <section className="glass p-5 grid gap-4 content-start" aria-label="Usage">
          <b>This period</b>
          <Bar label="Mailboxes (seats)" used={o.usage.mailboxes} of={o.usage.seats} hint="Each person's mailbox uses a seat." />
          <Bar label="Emails sent from apps, campaigns and automation" used={o.usage.sends} of={o.usage.includedSends} hint={o.usage.includedSends === null ? "No monthly cap on your plan." : o.usage.includedSends === 0 ? "Not included in your plan." : "Mail people send from their own mailboxes isn't counted."} />
          <div className="flex gap-4 text-[13px] muted"><span>{o.usage.domains} verified domain{o.usage.domains === 1 ? "" : "s"}</span><span>{o.usage.shared_inboxes} shared inbox{o.usage.shared_inboxes === 1 ? "" : "es"}</span></div>
        </section>
      </div>

      {!o.managedBy && <section className="grid gap-3 md:grid-cols-2 xl:grid-cols-4" aria-label="Plans">
        {plans.map((p) => { const price = priceIn(p, cur); return (
          <div key={p.id} className="glass p-5 grid gap-3 content-start" style={p.id === s.plan && s.status !== "trialing" ? { outline: "2px solid var(--accent)" } : undefined}>
            <div className="flex items-center gap-2"><b className="text-[18px] flex-1">{p.name}</b>{p.id === s.plan && <span className="chip">{s.status === "trialing" ? "Trying" : "Your plan"}</span>}</div>
            <div><span className="display text-[26px] font-extrabold">{price === null ? "Talk to us" : money(price, cur)}</span>{price !== null && <span className="muted text-[13px]"> per user / month{cur === "INR" ? " + GST" : ""}</span>}{price !== null && cur === "USD" && approx(price, local) && <div className="text-[13px] muted">{approx(price, local)} in {local!.currency}</div>}</div>
            {!p.price_confirmed && price !== null && <span className="chip tone-warn justify-self-start">Price to be confirmed</span>}
            <ul className="list-none m-0 p-0 grid gap-1.5 text-[14px]">
              <li className="flex gap-2"><Check size={15} className="tone-ok shrink-0 mt-0.5" />{Math.round(p.mailbox_quota_mb / 1024)} GB per mailbox</li>
              <li className="flex gap-2"><Check size={15} className="tone-ok shrink-0 mt-0.5" />{p.included_sends === null ? "Sending volume by agreement" : p.included_sends === 0 ? "Email from people's own mailboxes" : `${p.included_sends.toLocaleString("en-IN")} app/campaign emails a month`}</li>
              {FEATURES.map(([f, l]) => <li key={f} className={`flex gap-2 ${p.features[f] ? "" : "faint line-through"}`}><Check size={15} className={`shrink-0 mt-0.5 ${p.features[f] ? "tone-ok" : "opacity-0"}`} />{l}</li>)}
            </ul>
            {p.self_serve && price !== null
              ? <button className={`btn ${p.id === s.plan && paid ? "" : "btn-primary"}`} onClick={() => { setPick(p); setErr(null); setSeats(String(p.id === s.plan ? s.seats : Math.max(s.seats, o.usage.mailboxes, 1))); }}>{p.id === s.plan && paid ? "Change seats" : `Choose ${p.name}`}</button>
              : <a className="btn" href="mailto:sales@sampmail.example?subject=SampMail%20Enterprise">Contact us</a>}
          </div>
        ); })}
      </section>}

      {pick && (
        <form className="glass p-5 grid gap-3 max-w-[560px]" onSubmit={choose} aria-label={`Choose ${pick.name}`}>
          <b className="text-[18px]">{pick.name}: how many people?</b>
          <div className="field"><label htmlFor="b-seats">Seats</label><input id="b-seats" type="number" min={Math.max(1, o.usage.mailboxes)} max={100000} className="input w-[140px]" value={seats} onChange={(e) => setSeats(e.target.value)} /><span className="text-[12px] faint">At least {Math.max(1, o.usage.mailboxes)}: you have {o.usage.mailboxes} mailbox{o.usage.mailboxes === 1 ? "" : "es"}.</span></div>
          <div className="text-[14px]">{money(monthly, cur)} a month {taxNote(o)}{cur === "USD" && approx(monthly, local) ? ` (${approx(monthly, local)})` : ""}{paid && s.plan !== pick.id || (paid && n !== s.seats) ? (monthly > (curPrice ?? 0) * s.seats ? ". You're charged now for the rest of this period." : `. Takes effect on ${day(s.periodEnd)}.`) : ". The first month is invoiced now, payable within 7 days."}</div>
          {!o.profile && <div className="text-[13px] tone-warn">Add your billing details first; they go on the invoice and decide the currency. <button type="button" className="btn btn-sm" onClick={goDetails}>Add billing details</button></div>}
          {!o.canInvoice && <div className="text-[13px] tone-warn">Invoices can't be issued on this server yet. Contact support.</div>}
          {err && <div role="alert" className="tone-danger text-[14px]">{err}</div>}
          <div className="flex gap-2"><button className="btn btn-primary" disabled={busy || !o.profile || !o.canInvoice}>Confirm</button><button type="button" className="btn" onClick={() => setPick(null)}>Cancel</button></div>
        </form>
      )}
    </div>
  );
}

function Invoices({ o }: { o: Overview }) {
  const { orgId } = useSession();
  const [rows, setRows] = useState<InvoiceRow[] | null>(null);
  const [open, setOpen] = useState<Invoice | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const loadRows = useCallback(() => api<InvoiceRow[]>("GET", `/orgs/${orgId}/billing/invoices`).then(setRows).catch((e) => setErr(errText(e))), [orgId]);
  useEffect(() => { void loadRows(); }, [loadRows]);
  const show = async (id: string) => { try { setOpen(await api<Invoice>("GET", `/orgs/${orgId}/billing/invoices/${id}`)); } catch (e) { setErr(errText(e)); } };
  if (open) return <InvoiceView inv={open} upi={o.payment.upi} onBack={() => { setOpen(null); void loadRows(); }} onPaid={() => void show(open.id)} />;
  return (
    <div className="grid gap-4 mt-4">
      {err && <div role="alert" className="glass p-4 tone-danger">{err}</div>}
      <section className="glass p-2 scroll-x" aria-label="Invoices">
        {rows && rows.length === 0 ? <p className="muted p-4 m-0">No invoices yet. The first one is issued when you choose a plan.</p> : (
          <table className="w-full text-[14px] border-collapse min-w-[600px]">
            <thead><tr className="text-left muted text-[13px]"><th className="p-3 font-semibold">Invoice</th><th className="p-3 font-semibold">Issued</th><th className="p-3 font-semibold">Period</th><th className="p-3 font-semibold text-right">Total</th><th className="p-3 font-semibold">Status</th><th className="p-3"><span className="sr-only">Pay</span></th></tr></thead>
            <tbody>{rows?.map((r) => {
              const overdue = r.status === "open" && new Date(r.due_at) < new Date();
              return (
                <tr key={r.id} className="border-t border-[var(--border)]">
                  <td className="p-3"><button className="bg-transparent border-0 p-0 cursor-pointer font-semibold text-[var(--ink)] flex items-center gap-1.5 mono" onClick={() => void show(r.id)}><FileText size={14} />{r.number}</button></td>
                  <td className="p-3">{day(r.issued_at)}</td>
                  <td className="p-3 muted">{r.period_start ? `${day(r.period_start)} to ${day(r.period_end!)}` : "—"}</td>
                  <td className="p-3 text-right font-semibold">{money(r.total_paise, r.currency)}</td>
                  <td className="p-3"><span className={`chip ${r.status === "paid" ? "tone-ok" : overdue ? "tone-danger" : r.status === "void" ? "" : "tone-warn"}`}>{r.status === "paid" ? `Paid ${day(r.paid_at!)}` : r.status === "void" ? "Cancelled" : overdue ? `Overdue since ${day(r.due_at)}` : `Due ${day(r.due_at)}`}</span></td>
                  <td className="p-3 text-right">{r.status === "open" && o.payment.methods.length > 0 && <button className="btn btn-sm btn-primary" aria-label={`Pay ${r.number}`} onClick={() => void show(r.id)}>Pay</button>}</td>
                </tr>
              );
            })}</tbody>
          </table>
        )}
      </section>
      {o.payment.methods.length > 0 && (
        <p className="text-[14px] muted m-0">Open an invoice to pay it {o.payment.methods.map((m) => ({ online: "online (card, UPI app, net banking)", upi: "by UPI QR code", bank_transfer: "by bank transfer" })[m]).join(", ").replace(/, ([^,]*)$/, " or $1")}.</p>
      )}
    </div>
  );
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
function invoiceHtml(i: Invoice, upi: Overview["payment"]["upi"]) {
  const state = (c: string) => STATES.find(([k]) => k === c)?.[1] ?? c;
  const country = (c: string) => COUNTRIES.find(([k]) => k === c)?.[1] ?? c;
  const abroad = !!i.buyer.country && i.buyer.country !== "IN";
  const m = (v: number) => money(v, i.currency);
  const party = (p: Party) => `<b>${esc(p.legalName)}</b><br>${esc(p.address).replace(/\n/g, "<br>")}<br>${p.country && p.country !== "IN" ? `Country: ${esc(country(p.country))}` : `State: ${esc(state(p.stateCode))} (${esc(p.stateCode)})`}${p.gstin ? `<br>GSTIN: ${esc(p.gstin)}` : ""}${p.taxId ? `<br>Tax ID: ${esc(p.taxId)}` : ""}<br>${esc(p.email)}`;
  const row = (l: string, v: number, strong = false) => `<tr><td style="padding:6px 8px;text-align:right">${strong ? `<b>${l}</b>` : l}</td><td style="padding:6px 8px;text-align:right;width:140px">${strong ? `<b>${m(v)}</b>` : m(v)}</td></tr>`;
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(i.number)}</title><style>body{font:14px/1.5 Arial,Helvetica,sans-serif;color:#111;margin:32px}table{border-collapse:collapse;width:100%}th{background:#f2f4f8;text-align:left;padding:8px}td{vertical-align:top}.lines td{padding:8px;border-bottom:1px solid #e3e6ee}@media print{body{margin:12mm}}</style></head><body>
<h1 style="margin:0 0 4px;font-size:22px">Tax invoice</h1><div style="color:#555">${esc(i.number)} · issued ${day(i.issued_at)} · due ${day(i.due_at)}${i.status === "paid" ? ` · <b style="color:#0a7a4f">Paid ${day(i.paid_at!)}${i.payment_ref ? ` (ref ${esc(i.payment_ref)})` : ""}</b>` : i.status === "void" ? ` · <b style="color:#b42318">Cancelled: ${esc(i.void_reason ?? "")}</b>` : ""}</div>
<table style="margin:20px 0"><tr><td style="width:50%;padding-right:16px"><div style="color:#555;font-size:12px">From</div>${party(i.seller)}</td><td><div style="color:#555;font-size:12px">Bill to</div>${party(i.buyer)}</td></tr></table>
<div style="color:#555;font-size:12px;margin-bottom:6px">Place of supply: ${abroad ? `Outside India (${esc(country(i.buyer.country!))}), export of services` : `${esc(state(i.buyer.stateCode))} (${esc(i.buyer.stateCode)})`} · Currency: ${i.currency === "USD" ? "US dollars" : "Indian rupees"}</div>
<table class="lines"><tr><th>Description</th><th>SAC</th><th style="text-align:right">Qty</th><th style="text-align:right">Rate</th><th style="text-align:right">Amount</th></tr>
${i.lines.map((l) => `<tr><td>${esc(l.description)}</td><td>${esc(l.sac)}</td><td style="text-align:right">${l.quantity}</td><td style="text-align:right">${m(l.unit_paise)}</td><td style="text-align:right">${m(l.amount_paise)}</td></tr>`).join("")}</table>
<table style="margin-top:8px">${row("Taxable value", i.subtotal_paise)}${i.igst_paise ? row("IGST 18%", i.igst_paise) : abroad ? "" : row("CGST 9%", i.cgst_paise) + row("SGST 9%", i.sgst_paise)}${row("Total", i.total_paise, true)}</table>
${abroad && i.seller.exportLut ? `<p style="font-size:13px;margin-top:12px">Supply meant for export under Letter of Undertaking without payment of integrated tax (IGST). LUT ARN: ${esc(i.seller.exportLut)}</p>` : ""}
${i.status === "open" && upi && i.currency === "INR" ? `<div style="margin-top:20px"><b>Pay by UPI</b> to <span style="font-family:monospace">${esc(upi.vpa)}</span> (${esc(upi.payee)}), with the invoice number as the note.</div>` : ""}
${i.status === "open" && i.seller.bankDetails ? `<div style="margin-top:12px"><b>Pay by bank transfer</b><pre style="font:13px/1.5 monospace;margin:4px 0 0">${esc(i.seller.bankDetails)}</pre></div>` : ""}
<p style="color:#777;font-size:12px;margin-top:24px">This is a computer-generated invoice. Whether tax is payable on reverse charge: No.</p></body></html>`;
}

function InvoiceView({ inv, upi, onBack, onPaid }: { inv: Invoice; upi: Overview["payment"]["upi"]; onBack: () => void; onPaid: () => void }) {
  const html = useMemo(() => invoiceHtml(inv, upi), [inv, upi]);
  const print = () => { const w = (document.getElementById("invoice-frame") as HTMLIFrameElement | null)?.contentWindow; w?.focus(); w?.print(); };
  return (
    <div className="grid gap-3 mt-4">
      <div className="flex gap-2"><button className="btn btn-sm" onClick={onBack}><ArrowLeft size={14} /> Invoices</button><span className="flex-1" /><button className="btn btn-sm" onClick={print}><Printer size={14} /> Print or save as PDF</button></div>
      <PayInvoice invoiceId={inv.id} onPaid={onPaid} />
      <iframe id="invoice-frame" title={`Invoice ${inv.number}`} srcDoc={html} className="w-full rounded-[12px] bg-white" style={{ height: "75vh", border: "1px solid var(--border)" }} />
    </div>
  );
}

function Details({ o, onSaved }: { o: Overview; onSaved: (o: Overview) => void }) {
  const { orgId } = useSession();
  const { notify } = useStore();
  const p = o.profile;
  const [f, setF] = useState({ legalName: p?.legal_name ?? "", country: p?.country ?? (o.subscription.currency === "USD" ? "" : "IN"), gstin: p?.gstin ?? "", taxId: p?.tax_id ?? "", address: p?.address ?? "", stateCode: p?.state_code === "96" ? "" : p?.state_code ?? "", email: p?.email ?? "" });
  const india = f.country === "IN";
  const [err, setErr] = useState<ApiError | null>(null);
  const save = async (e: FormEvent) => {
    e.preventDefault();
    try { onSaved(await api<Overview>("PUT", `/orgs/${orgId}/billing/profile`, india ? { ...f, taxId: null, gstin: f.gstin.trim() || null } : { ...f, stateCode: undefined, gstin: null, taxId: f.taxId.trim() || null })); setErr(null); notify("Billing details saved. New invoices use them."); } catch (e2) { setErr(e2 as ApiError); }
  };
  const fe = (k: string) => err?.field(k) && <span className="text-[13px] tone-danger">{err.field(k)}</span>;
  return (
    <form className="glass p-5 grid gap-3 mt-4 max-w-[640px]" onSubmit={save}>
      <p className="text-[14px] muted m-0">These appear on your invoices. Changing them doesn't alter invoices already issued. Your country sets the price list: India is billed in rupees with GST, every other country in US dollars.</p>
      <div className="field"><label htmlFor="bd-name">Legal name</label><input id="bd-name" className="input" value={f.legalName} onChange={(e) => setF({ ...f, legalName: e.target.value })} required />{fe("legalName")}</div>
      <div className="field"><label htmlFor="bd-country">Country</label><select id="bd-country" value={f.country} onChange={(e) => setF({ ...f, country: e.target.value })} required><option value="">Choose…</option>{COUNTRIES.map(([c, n]) => <option key={c} value={c}>{n}</option>)}</select>{fe("country")}<span className="text-[12px] faint">{f.country ? (india ? "Billed in Indian rupees, with GST." : "Billed in US dollars.") : ""}</span></div>
      {india && <div className="field"><label htmlFor="bd-gstin">GSTIN (if registered)</label><input id="bd-gstin" className="input mono" value={f.gstin} maxLength={15} onChange={(e) => { const g = e.target.value.toUpperCase(); setF({ ...f, gstin: g, stateCode: /^[0-9]{2}/.test(g) ? g.slice(0, 2) : f.stateCode }); }} />{fe("gstin")}<span className="text-[12px] faint">With a GSTIN you can claim input tax credit on our invoices.</span></div>}
      {!india && f.country && <div className="field"><label htmlFor="bd-tax">VAT or tax ID (optional)</label><input id="bd-tax" className="input mono" value={f.taxId} maxLength={40} onChange={(e) => setF({ ...f, taxId: e.target.value })} />{fe("taxId")}<span className="text-[12px] faint">Printed on your invoices if your tax office needs it.</span></div>}
      <div className="field"><label htmlFor="bd-address">Billing address</label><textarea id="bd-address" className="input min-h-[80px]" value={f.address} onChange={(e) => setF({ ...f, address: e.target.value })} required />{fe("address")}</div>
      {india && <div className="field"><label htmlFor="bd-state">State</label><select id="bd-state" value={f.stateCode} onChange={(e) => setF({ ...f, stateCode: e.target.value })} required><option value="">Choose…</option>{STATES.filter(([c]) => c !== "96").map(([c, n]) => <option key={c} value={c}>{n}</option>)}</select>{fe("stateCode")}</div>}
      <div className="field"><label htmlFor="bd-email">Invoices go to</label><input id="bd-email" type="email" className="input" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} required />{fe("email")}</div>
      {err && !err.fields.length && <div role="alert" className="tone-danger text-[14px]">{err.message}</div>}
      <div><button className="btn btn-primary">Save billing details</button></div>
    </form>
  );
}
