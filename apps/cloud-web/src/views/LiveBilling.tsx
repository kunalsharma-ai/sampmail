"use client";

import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { ArrowLeft, Check, CircleAlert, FileText, HardDrive, Minus, Plus, Printer, RefreshCw, Send, Server, Sparkles } from "lucide-react";
import { useSession } from "@/lib/session";
import { useStore } from "@/lib/store";
import { api, ApiError, serverMeta, can } from "@/lib/api";
import { InfoButton } from "@/components/InfoButton";
import { approx, inr, money, type Currency, type Local, type Pricing } from "@/lib/money";
import { LiveReseller } from "./LiveReseller";
import { CostsTab } from "./LiveCosts";
import { WalletPanel } from "./LiveMessaging";
import { PayInvoice } from "./PayInvoice";

/** Live billing (SampMail Cloud): plan and usage, GST invoices, billing details. */

type Feature = "transactional" | "campaigns" | "automation" | "sharedInboxes" | "templates" | "deliveryReports" | "ai" | "sso";
interface Plan { id: string; name: string; price_paise: number | null; price_usd_cents: number | null; monthly_price_paise: number | null; monthly_price_usd_cents: number | null; sends_per_seat: number | null; ai_actions_per_seat: number | null; min_seats: number; sso_enforce: boolean; report_days: number | null; price_confirmed: boolean; mailbox_quota_mb: number; included_sends: number | null; features: Record<Feature, boolean>; self_serve: boolean }
interface Overview {
  subscription: { plan: string; planName: string; currency: Currency; cycle: Cycle; pendingCycle: Cycle | null; status: "trialing" | "active" | "past_due" | "suspended" | "expired" | "cancelled"; seats: number; trialEndsAt: string | null; periodStart: string; periodEnd: string; cancelAtPeriodEnd: boolean; pendingPlan: string | null; pendingSeats: number | null; blocked: string | null };
  usage: { mailboxes: number; shared_inboxes: number; domains: number; seats: number; sends: number; includedSends: number | null; windowStart: string; windowEnd: string; aiActions: number | null; aiUsed: number };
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
type Cycle = "monthly" | "yearly";
/** Per user per month: the list price on yearly billing, the monthly price (about 20% more) on monthly billing. */
const priceIn = (p: Plan, c: Currency, cycle: Cycle = "yearly") =>
  c === "USD" ? (cycle === "monthly" ? p.monthly_price_usd_cents ?? p.price_usd_cents : p.price_usd_cents) : (cycle === "monthly" ? p.monthly_price_paise ?? p.price_paise : p.price_paise);
const sendsText = (p: Plan) => p.included_sends === null ? "Sending volume by agreement" : p.included_sends === 0 && !p.sends_per_seat ? "Email from people's own mailboxes"
  : p.sends_per_seat ? `${p.sends_per_seat.toLocaleString("en-IN")} app/campaign emails per user a month (at least ${p.included_sends.toLocaleString("en-IN")})` : `${p.included_sends.toLocaleString("en-IN")} app/campaign emails a month`;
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
  const [tab, setTab] = useState<"plan" | "costs" | "wallet" | "invoices" | "details" | "reseller">(typeof window !== "undefined" && window.location.hash.includes("costs") ? "costs" : "plan");
  const [o, setO] = useState<Overview | null>(null);
  const [plans, setPlans] = useState<Plan[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const canBill = can(org, "billing.manage");
  const load = useCallback(async () => {
    try { const [x, p] = await Promise.all([api<Overview>("GET", `/orgs/${orgId}/billing`), api<Plan[]>("GET", "/plans")]); setO(x); setPlans(p); setErr(null); } catch (e) { setErr(errText(e)); }
  }, [orgId]);
  useEffect(() => { serverMeta().then((m) => setEnabled(m.product === "cloud")).catch(() => setEnabled(false)); }, []);
  useEffect(() => { if (enabled && canBill) void load(); }, [enabled, canBill, load]);

  const tabs: [typeof tab, string][] = [["plan", "Plan and usage"], ["costs", "Cost intelligence"], ["wallet", "Wallet"]];
  if (!o?.managedBy) tabs.push(["invoices", "Invoices"], ["details", "Billing details"]);
  if (o && !o.managedBy && can(org, "reseller.manage")) tabs.push(["reseller", "Reseller"]);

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
      {o && tab === "costs" && <CostsTab />}
      {o && tab === "wallet" && <WalletPanel />}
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
  const fresh = !paid;
  // The prices shown: the cycle being chosen (new plans), or the current one (changes are charged at it until the switch).
  const [cycle, setCycle] = useState<Cycle>(paid ? s.cycle : "yearly");
  const [local, setLocal] = useState<Local | null>(null);
  useEffect(() => { if (cur === "USD") api<Pricing>("GET", "/pricing").then((x) => setLocal(x.local)).catch(() => setLocal(null)); }, [cur]);
  const chargeCycle: Cycle = fresh ? cycle : s.cycle;
  const pickPrice = pick ? priceIn(pick, cur, chargeCycle) : null;
  const monthly = pickPrice ? pickPrice * n : 0;
  const curPrice = current ? priceIn(current, cur, s.cycle) : null;
  const minSeats = Math.max(pick?.min_seats ?? 1, o.usage.mailboxes, 1);

  const choose = async (e: FormEvent) => {
    e.preventDefault(); if (!pick) return;
    setBusy(true);
    try {
      const x = await api<Overview>("POST", `/orgs/${orgId}/billing/subscription`, { planId: pick.id, seats: n, cycle });
      setPick(null); setErr(null); onChanged(x);
      notify(x.change === "started" ? `You're on ${x.subscription.planName}. Invoice ${x.invoice?.number} is ready.` : x.change === "upgraded" ? `Changed now${x.invoice ? `; invoice ${x.invoice.number} covers the rest of this period` : ""}.` : x.change === "scheduled" ? `The change starts on ${day(s.periodEnd)}.` : "Nothing changed.");
      setCycle(x.subscription.pendingCycle ?? x.subscription.cycle);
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
              : paid ? `${s.seats} seat${s.seats === 1 ? "" : "s"}${curPrice && !o.managedBy ? ` · ${money(curPrice * s.seats, cur)} a month ${taxNote(o)}, billed ${s.cycle}` : ""} · this period ${day(s.periodStart)} to ${day(s.periodEnd)}`
              : o.managedBy ? "" : "Choose a plan below to start again."}
          </div>
          {s.pendingCycle && <div className="text-[13px] tone-warn">Billing switches to {s.pendingCycle} on {day(s.periodEnd)}.</div>}
          {s.pendingPlan && <div className="text-[13px] tone-warn">From {day(s.periodEnd)}: {plans.find((p) => p.id === s.pendingPlan)?.name}, {s.pendingSeats} seats.</div>}
          {s.cancelAtPeriodEnd && <div className="text-[13px] tone-warn">Ends on {day(s.periodEnd)}. <button className="btn btn-sm" onClick={() => void cancel(false)}>Keep my plan</button></div>}
          {o.managedBy && <div className="text-[14px]">Your plan is provided by <b>{o.managedBy.name}</b>. To change it or add seats, write to <a href={`mailto:${o.managedBy.supportEmail}`}>{o.managedBy.supportEmail}</a>.</div>}
          {paid && !s.cancelAtPeriodEnd && !o.managedBy && <button className="btn btn-sm justify-self-start" onClick={() => void cancel(true)}>Cancel at period end</button>}
        </section>
        <section className="glass p-5 grid gap-4 content-start" aria-label="Usage">
          <b>This month <span className="muted font-normal text-[13px]">(resets {day(o.usage.windowEnd)})</span></b>
          <Bar label="Mailboxes (seats)" used={o.usage.mailboxes} of={o.usage.seats} hint="Each person's mailbox uses a seat." />
          <Bar label="Emails sent from apps, campaigns and automation" used={o.usage.sends} of={o.usage.includedSends} hint={o.usage.includedSends === null ? "No monthly cap on your plan." : o.usage.includedSends === 0 ? "Not included in your plan." : "Mail people send from their own mailboxes isn't counted."} />
          {o.usage.aiActions !== null && <Bar label="AI actions" used={o.usage.aiUsed} of={o.usage.aiActions} hint="Writing help, reply suggestions and summaries. Your plan's allowance per user, pooled." />}
          <div className="flex gap-4 text-[13px] muted"><span>{o.usage.domains} verified domain{o.usage.domains === 1 ? "" : "s"}</span><span>{o.usage.shared_inboxes} shared inbox{o.usage.shared_inboxes === 1 ? "" : "es"}</span></div>
        </section>
      </div>

      {!o.managedBy && <Addons o={o} onChanged={onChanged} />}

      {!o.managedBy && <div className="flex items-center gap-3 flex-wrap">
        <div className="tabs" role="radiogroup" aria-label="Billing cycle">
          <button role="radio" aria-checked={cycle === "monthly"} className="tab" onClick={() => setCycle("monthly")}>Monthly</button>
          <button role="radio" aria-checked={cycle === "yearly"} className="tab" onClick={() => setCycle("yearly")}>Yearly (save about 17%)</button>
        </div>
        <span className="text-[13px] muted">{cycle === "yearly" ? "Paid for 12 months at a time." : "Paid month by month; about 20% more than yearly."}{paid && cycle !== s.cycle ? ` Switching starts on ${day(s.periodEnd)}.` : ""}</span>
      </div>}
      {!o.managedBy && <section className="grid gap-3 md:grid-cols-2 xl:grid-cols-4" aria-label="Plans">
        {plans.map((p) => { const price = priceIn(p, cur, cycle); return (
          <div key={p.id} className="glass p-5 grid gap-3 content-start" style={p.id === s.plan && s.status !== "trialing" ? { outline: "2px solid var(--accent)" } : undefined}>
            <div className="flex items-center gap-2"><b className="text-[18px] flex-1">{p.name}</b>{p.id === s.plan && <span className="chip">{s.status === "trialing" ? "Trying" : "Your plan"}</span>}</div>
            <div><span className="display text-[26px] font-extrabold">{price === null ? "Talk to us" : money(price, cur)}</span>{price !== null && <span className="muted text-[13px]"> per user / month{cur === "INR" ? " + GST" : ""}{cycle === "yearly" ? ", billed yearly" : ""}</span>}{price !== null && cur === "USD" && approx(price, local) && <div className="text-[13px] muted">{approx(price, local)} in {local!.currency}</div>}</div>
            {!p.price_confirmed && price !== null && <span className="chip tone-warn justify-self-start">Price to be confirmed</span>}
            <ul className="list-none m-0 p-0 grid gap-1.5 text-[14px]">
              <li className="flex gap-2"><Check size={15} className="tone-ok shrink-0 mt-0.5" />{Math.round(p.mailbox_quota_mb / 1024)} GB per mailbox</li>
              <li className="flex gap-2"><Check size={15} className="tone-ok shrink-0 mt-0.5" />{sendsText(p)}</li>
              {p.ai_actions_per_seat !== null && p.features.ai && <li className="flex gap-2"><Check size={15} className="tone-ok shrink-0 mt-0.5" />{p.ai_actions_per_seat.toLocaleString("en-IN")} AI actions per user a month</li>}
              {p.features.sso && <li className="flex gap-2"><Check size={15} className="tone-ok shrink-0 mt-0.5" />{p.sso_enforce ? "Can require single sign-on for everyone" : "Single sign-on alongside passwords"}</li>}
              {p.min_seats > 1 && <li className="flex gap-2 muted"><Check size={15} className="opacity-0 shrink-0 mt-0.5" />From {p.min_seats} users</li>}
              {FEATURES.map(([f, l]) => <li key={f} className={`flex gap-2 ${p.features[f] ? "" : "faint line-through"}`}><Check size={15} className={`shrink-0 mt-0.5 ${p.features[f] ? "tone-ok" : "opacity-0"}`} />{l}</li>)}
            </ul>
            {p.self_serve && price !== null
              ? <button className={`btn ${p.id === s.plan && paid ? "" : "btn-primary"}`} onClick={() => { setPick(p); setErr(null); setSeats(String(p.id === s.plan ? s.seats : Math.max(s.seats, o.usage.mailboxes, p.min_seats, 1))); }}>{p.id === s.plan && paid ? "Change seats" : `Choose ${p.name}`}</button>
              : <a className="btn" href="mailto:sales@sampmail.example?subject=SampMail%20Enterprise">Contact us</a>}
          </div>
        ); })}
      </section>}

      {pick && (
        <form className="glass p-5 grid gap-3 max-w-[560px]" onSubmit={choose} aria-label={`Choose ${pick.name}`}>
          <b className="text-[18px]">{pick.name}: how many people?</b>
          <div className="field"><label htmlFor="b-seats">Seats</label><input id="b-seats" type="number" min={minSeats} max={100000} className="input w-[140px]" value={seats} onChange={(e) => setSeats(e.target.value)} /><span className="text-[12px] faint">At least {minSeats}: {(pick.min_seats ?? 1) > 1 ? `${pick.name} starts at ${pick.min_seats} users, and ` : ""}you have {o.usage.mailboxes} mailbox{o.usage.mailboxes === 1 ? "" : "es"}.</span></div>
          <div className="text-[14px]">{money(monthly, cur)} a month {taxNote(o)}{cur === "USD" && approx(monthly, local) ? ` (${approx(monthly, local)})` : ""}{paid && s.plan !== pick.id || (paid && n !== s.seats) ? (monthly > (curPrice ?? 0) * s.seats ? ". You're charged now for the rest of this period." : `. Takes effect on ${day(s.periodEnd)}.`) : chargeCycle === "yearly" ? `. Billed yearly: ${money(monthly * 12, cur)} for 12 months is invoiced now, payable within 7 days.` : ". The first month is invoiced now, payable within 7 days."}{paid && cycle !== s.cycle ? ` Your billing switches to ${cycle} on ${day(s.periodEnd)}.` : ""}</div>
          {!o.profile && <div className="text-[13px] tone-warn">Add your billing details first; they go on the invoice and decide the currency. <button type="button" className="btn btn-sm" onClick={goDetails}>Add billing details</button></div>}
          {!o.canInvoice && <div className="text-[13px] tone-warn">Invoices can't be issued on this server yet. Contact support.</div>}
          {err && <div role="alert" className="tone-danger text-[14px]">{err}</div>}
          <div className="flex gap-2"><button className="btn btn-primary" disabled={busy || !o.profile || !o.canInvoice}>Confirm</button><button type="button" className="btn" onClick={() => setPick(null)}>Cancel</button></div>
        </form>
      )}
    </div>
  );
}

interface Addon { kind: "sends" | "storage" | "ip" | "ai"; name: string; unit: string; unitSize: number; perSeat: boolean; price: number; maxQuantity: number; quantity: number; pendingQuantity: number | null; assigned: string[]; available: boolean; reason: string | null }
interface AddonList { currency: Currency; seats: number; cycle: Cycle; periodEnd: string; addons: Addon[]; change?: "added" | "none" | "scheduled"; invoice?: { id: string; number: string } | null }
const ADDON_LOOK: Record<Addon["kind"], [typeof Send, string, string]> = { sends: [Send, "#315CF5", "#00CFE8"], storage: [HardDrive, "#00CFA6", "#00CFE8"], ip: [Server, "#875CFF", "#FF7185"], ai: [Sparkles, "#E7C58B", "#FF7185"] };

/** Add-ons: more applies at once (the rest of the period is invoiced now); less waits for the next renewal. */
function Addons({ o, onChanged }: { o: Overview; onChanged: (o: Overview) => void }) {
  const { orgId } = useSession();
  const { notify } = useStore();
  const [a, setA] = useState<AddonList | null>(null);
  const [want, setWant] = useState<Record<string, number>>({});
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const load = useCallback(async () => { try { const x = await api<AddonList>("GET", `/orgs/${orgId}/billing/addons`); setA(x); setWant({}); } catch (e) { setErr(errText(e)); } }, [orgId]);
  useEffect(() => { void load(); }, [load, o]);
  if (!a) return err ? <div role="alert" className="tone-danger text-[14px]">{err}</div> : null;
  const cur = a.currency;
  const save = async (x: Addon) => {
    const q = want[x.kind] ?? x.quantity;
    setBusy(x.kind); setErr(null);
    try {
      const r = await api<AddonList>("PUT", `/orgs/${orgId}/billing/addons/${x.kind}`, { quantity: q });
      setA(r); setWant({});
      notify(r.change === "added" ? `${x.name}: ${q} now${r.invoice ? `. Invoice ${r.invoice.number} covers the rest of this period` : ""}.` : r.change === "scheduled" ? `${x.name} goes down to ${q} on ${day(a.periodEnd)}.` : "Nothing changed.");
      onChanged(await api<Overview>("GET", `/orgs/${orgId}/billing`));
    } catch (e) { setErr(errText(e)); } finally { setBusy(null); }
  };
  return (
    <section className="glass p-5 grid gap-4" aria-label="Add-ons">
      <div className="flex flex-wrap items-baseline gap-2"><b className="text-[18px] flex-1">Add-ons</b><span className="text-[13px] muted">Prices are per month{a.cycle === "yearly" ? ", billed with your yearly plan" : ""}{cur === "INR" ? ", plus GST" : ""}. Adding more is charged now for the rest of this period; taking some away applies on {day(a.periodEnd)}.</span></div>
      {err && <div role="alert" className="tone-danger text-[14px]">{err}</div>}
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
        {a.addons.map((x) => {
          const [Icon, c1, c2] = ADDON_LOOK[x.kind];
          const q = want[x.kind] ?? x.quantity;
          const each = x.price * (x.perSeat ? a.seats : 1);
          const extra = q - x.quantity;
          return (
            <div key={x.kind} className="rounded-[18px] p-4 grid gap-3 content-start" style={{ background: `linear-gradient(135deg, ${c1}22, ${c2}14)`, border: `1px solid ${c1}55` }} data-addon={x.kind}>
              <div className="flex items-center gap-3">
                <span className="grid place-items-center w-10 h-10 rounded-[12px] shrink-0" style={{ background: `linear-gradient(135deg, ${c1}, ${c2})`, color: "#fff" }}><Icon size={19} /></span>
                <div className="grid"><b>{x.name}</b><span className="text-[12px] muted">{x.unit}</span></div>
              </div>
              <div><span className="display text-[22px] font-extrabold">{money(x.price, cur)}</span><span className="text-[13px] muted"> {x.perSeat ? "per user " : ""}a month</span>{x.perSeat && <div className="text-[12px] faint">{money(each, cur)} a month for your {a.seats} users</div>}</div>
              {x.available || x.quantity > 0 ? (
                <div className="flex items-center gap-2">
                  <button className="btn btn-sm" aria-label={`Fewer: ${x.name}`} disabled={q <= 0} onClick={() => setWant({ ...want, [x.kind]: Math.max(0, q - 1) })}><Minus size={14} /></button>
                  <input className="input w-[70px] text-center" aria-label={`${x.name} quantity`} type="number" min={0} max={x.maxQuantity} value={q} onChange={(e) => setWant({ ...want, [x.kind]: Math.max(0, Math.min(x.maxQuantity, Number(e.target.value) || 0)) })} />
                  <button className="btn btn-sm" aria-label={`More: ${x.name}`} disabled={q >= x.maxQuantity || !x.available} onClick={() => setWant({ ...want, [x.kind]: q + 1 })}><Plus size={14} /></button>
                  {q !== x.quantity && <button className="btn btn-sm btn-primary" disabled={busy === x.kind} onClick={() => void save(x)}>{extra > 0 ? "Add" : "Reduce"}</button>}
                </div>
              ) : <span className="chip justify-self-start">{x.reason}</span>}
              {extra > 0 && <span className="text-[12px]">+{money(extra * each, cur)} a month; the rest of this period is invoiced now.</span>}
              {extra < 0 && <span className="text-[12px]">Goes down on {day(a.periodEnd)}; you keep what you've paid for until then.</span>}
              {x.pendingQuantity !== null && <span className="text-[12px] tone-warn">Going down to {x.pendingQuantity} on {day(a.periodEnd)}.</span>}
              {x.kind === "ip" && x.quantity > 0 && <span className="text-[12px] muted">{x.assigned.length ? <>Your IP{x.assigned.length === 1 ? "" : "s"}: <span className="mono">{x.assigned.join(", ")}</span></> : "Our hosting team is setting it up; the address shows here when it's ready."}</span>}
            </div>
          );
        })}
      </div>
    </section>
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
/** Amount in words, as Indian invoices show it: 87910 INR → "Rupees eight hundred seventy-nine and ten paise only". */
function inWords(minor: number, currency: Currency | string) {
  const ones = ["", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
  const tens = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
  const two = (n: number) => (n < 20 ? ones[n] : tens[Math.floor(n / 10)] + (n % 10 ? "-" + ones[n % 10] : ""));
  const three = (n: number) => [n >= 100 ? ones[Math.floor(n / 100)] + " hundred" : "", two(n % 100)].filter(Boolean).join(" ");
  const say = (n: number): string => {
    if (n === 0) return "zero";
    const parts: string[] = [];
    const scale: [number, string][] = currency === "INR" ? [[1e7, "crore"], [1e5, "lakh"], [1e3, "thousand"]] : [[1e9, "billion"], [1e6, "million"], [1e3, "thousand"]];
    for (const [v, w] of scale) if (n >= v) { parts.push(`${say(Math.floor(n / v))} ${w}`); n %= v; }
    if (n) parts.push(three(n));
    return parts.join(" ");
  };
  const major = Math.floor(minor / 100), cents = minor % 100;
  const [big, small] = currency === "USD" ? ["US dollars", "cents"] : ["Rupees", "paise"];
  const text = currency === "USD" ? `${say(major)} ${big}${cents ? ` and ${say(cents)} ${small}` : ""}` : `${big} ${say(major)}${cents ? ` and ${say(cents)} ${small}` : ""}`;
  return text.charAt(0).toUpperCase() + text.slice(1) + " only";
}

/**
 * The invoice as a printable page in SampMail's colours: gradient header, status badge, cards for the parties,
 * a striped line table, a totals panel, ways to pay while it's open, and a paid/cancelled stamp. Colours print
 * as shown (print-color-adjust) so the PDF matches the screen.
 */
function invoiceHtml(i: Invoice, upi: Overview["payment"]["upi"]) {
  const state = (c: string) => STATES.find(([k]) => k === c)?.[1] ?? c;
  const country = (c: string) => COUNTRIES.find(([k]) => k === c)?.[1] ?? c;
  const abroad = !!i.buyer.country && i.buyer.country !== "IN";
  const m = (v: number) => money(v, i.currency);
  const overdue = i.status === "open" && new Date(i.due_at) < new Date();
  const [badge, badgeBg, badgeInk] = i.status === "paid" ? [`Paid ${day(i.paid_at!)}`, "#00CFA6", "#04261f"] : i.status === "void" ? ["Cancelled", "#FF7185", "#3a0712"] : overdue ? ["Overdue", "#FF7185", "#3a0712"] : [`Due ${day(i.due_at)}`, "#E7C58B", "#3a2a07"];
  const party = (label: string, accent: string, p: Party) => `<div class="card" style="border-top:4px solid ${accent}">
    <div class="eyebrow" style="color:${accent}">${label}</div>
    <div class="pname">${esc(p.legalName)}</div>
    <div class="muted">${esc(p.address).replace(/\n/g, "<br>")}</div>
    <div class="kv">${p.country && p.country !== "IN" ? `<span>Country: ${esc(country(p.country))}</span>` : `<span>State: ${esc(state(p.stateCode))} (${esc(p.stateCode)})</span>`}${p.gstin ? `<span>GSTIN: <b class="mono">${esc(p.gstin)}</b></span>` : ""}${p.taxId ? `<span>Tax ID: <b class="mono">${esc(p.taxId)}</b></span>` : ""}<span>${esc(p.email)}</span></div>
  </div>`;
  const taxRows = i.igst_paise ? [["IGST 18%", i.igst_paise]] : abroad ? [["IGST (export under LUT)", 0]] : [["CGST 9%", i.cgst_paise], ["SGST 9%", i.sgst_paise]];
  const pay = i.status !== "open" ? "" : [
    upi && i.currency === "INR" ? `<div class="paybox"><div class="eyebrow" style="color:#875CFF">Pay by UPI</div><div class="mono big">${esc(upi.vpa)}</div><div class="muted">${esc(upi.payee)} · add <b>${esc(i.number)}</b> as the note</div></div>` : "",
    i.seller.bankDetails ? `<div class="paybox"><div class="eyebrow" style="color:#315CF5">Pay by bank transfer</div><pre class="mono">${esc(i.seller.bankDetails)}</pre><div class="muted">Quote <b>${esc(i.number)}</b> as the reference</div></div>` : "",
  ].filter(Boolean).join("");
  const stamp = i.status === "paid" ? `<div class="stamp" style="color:#00a585;border-color:#00a585">PAID</div>` : i.status === "void" ? `<div class="stamp" style="color:#e0445f;border-color:#e0445f">CANCELLED</div>` : "";
  const logo = `<svg width="40" height="40" viewBox="0 0 40 40" aria-hidden="true"><defs><linearGradient id="lg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ffffff" stop-opacity=".95"/><stop offset="1" stop-color="#ffffff" stop-opacity=".7"/></linearGradient></defs><rect width="40" height="40" rx="11" fill="rgba(255,255,255,.16)" stroke="rgba(255,255,255,.45)"/><rect x="9" y="12" width="22" height="16" rx="3.5" fill="none" stroke="url(#lg)" stroke-width="2.2"/><path d="M10 14l10 7 10-7" fill="none" stroke="url(#lg)" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(i.number)}</title><style>
*{box-sizing:border-box;-webkit-print-color-adjust:exact;print-color-adjust:exact}
body{font:13.5px/1.55 "Segoe UI",Inter,Roboto,Arial,Helvetica,sans-serif;color:#10182C;margin:0;background:#eef1f8}
.page{max-width:880px;margin:24px auto;background:#fff;border-radius:18px;overflow:hidden;box-shadow:0 10px 40px rgba(16,24,44,.12);position:relative}
.head{background:linear-gradient(120deg,#10182C 0%,#315CF5 48%,#875CFF 78%,#00CFE8 120%);color:#fff;padding:28px 34px 26px;display:flex;gap:18px;align-items:flex-start}
.brand{display:flex;gap:12px;align-items:center;flex:1}.brand b{font-size:22px;letter-spacing:-.3px}.brand small{display:block;opacity:.8;font-size:12px}
.title{text-align:right}.title h1{margin:0;font-size:28px;letter-spacing:-.5px;font-weight:800}.title .no{opacity:.9;font-family:ui-monospace,Menlo,Consolas,monospace;font-size:13px}
.badge{display:inline-block;margin-top:8px;padding:4px 12px;border-radius:999px;font-weight:700;font-size:12px}
.ribbon{height:6px;background:linear-gradient(90deg,#00CFE8,#00CFA6,#E7C58B,#FF7185,#875CFF)}
.body{padding:26px 34px 30px}
.meta{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin-bottom:18px}
.meta div{background:#f5f7fc;border-radius:12px;padding:10px 12px}.meta span{display:block;font-size:11px;text-transform:uppercase;letter-spacing:.06em;color:#64708a}.meta b{font-size:15px}
.meta .due{background:linear-gradient(135deg,#315CF5,#875CFF);color:#fff}.meta .due span{color:rgba(255,255,255,.8)}.meta .due b{font-size:19px}
.parties{display:grid;grid-template-columns:1fr 1fr;gap:14px}
.card{border:1px solid #e3e8f3;border-radius:14px;padding:14px 16px;background:#fff}
.eyebrow{font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:.08em;margin-bottom:4px}
.pname{font-weight:700;font-size:15.5px}.muted{color:#5b6782}.kv{display:grid;gap:1px;margin-top:6px;font-size:12.5px;color:#3c4763}
.mono{font-family:ui-monospace,Menlo,Consolas,monospace}
.chips{display:flex;flex-wrap:wrap;gap:8px;margin:16px 0 12px}.chip{background:#eef2ff;color:#2848c4;border-radius:999px;padding:3px 11px;font-size:12px;font-weight:600}.chip.c2{background:#e6fbf7;color:#007f68}.chip.c3{background:#f3edff;color:#6a3fe0}
table{border-collapse:separate;border-spacing:0;width:100%}
.lines th{background:#10182C;color:#fff;text-align:left;padding:10px 12px;font-size:12px;letter-spacing:.04em;text-transform:uppercase}
.lines th:first-child{border-radius:10px 0 0 10px}.lines th:last-child{border-radius:0 10px 10px 0}
.lines td{padding:11px 12px;border-bottom:1px solid #edf0f7;vertical-align:top}.lines tr:nth-child(even) td{background:#f8faff}
.r{text-align:right;white-space:nowrap}
.bottom{display:grid;grid-template-columns:1fr 320px;gap:18px;margin-top:18px;align-items:start}
.words{background:#fffaf0;border:1px solid #f1e2bf;border-radius:12px;padding:12px 14px;font-size:12.5px}.words b{display:block;font-size:11px;text-transform:uppercase;letter-spacing:.06em;color:#9a7a2c;margin-bottom:2px}
.totals{border:1px solid #e3e8f3;border-radius:14px;overflow:hidden}.totals td{padding:9px 14px}.totals tr+tr td{border-top:1px solid #edf0f7}
.totals .grand td{color:#fff;font-size:17px;font-weight:800;border-top:0}.totals .grand td:first-child{background:linear-gradient(90deg,#315CF5,#5d5cf8)}.totals .grand td:last-child{background:linear-gradient(90deg,#5d5cf8,#875CFF)}
.lut{margin-top:14px;padding:10px 14px;border-left:4px solid #00CFE8;background:#ecfcff;border-radius:8px;font-size:12.5px}
.pay{display:grid;grid-template-columns:1fr 1fr;gap:14px;margin-top:18px}
.paybox{border:1.5px dashed #c9d3ee;border-radius:14px;padding:12px 16px}.paybox pre{margin:4px 0;font-size:12.5px;white-space:pre-wrap}.big{font-size:16px;font-weight:700;margin:2px 0}
.foot{display:flex;gap:16px;align-items:center;justify-content:space-between;border-top:1px solid #edf0f7;padding:16px 34px;font-size:11.5px;color:#6b7690;background:#fbfcff}
.foot .ty{font-weight:700;color:#315CF5;font-size:13px}
.stamp{display:inline-block;margin:18px 0 0 24px;transform:rotate(-10deg);border:4px solid;border-radius:14px;padding:4px 18px;font-size:30px;font-weight:900;letter-spacing:.12em;opacity:.7}
.note{color:#b42318;font-weight:600}
@media print{body{background:#fff}.page{margin:0;box-shadow:none;border-radius:0;max-width:none}@page{margin:10mm}}
@media (max-width:640px){.meta,.parties,.bottom,.pay{grid-template-columns:1fr}.head{flex-direction:column}.title{text-align:left}}
</style></head><body><div class="page">
<div class="head"><div class="brand">${logo}<div><b>SampMail</b><small>${esc(i.seller.legalName)}</small></div></div>
<div class="title"><h1>Tax invoice</h1><div class="no">${esc(i.number)}</div><span class="badge" style="background:${badgeBg};color:${badgeInk}">${badge}</span></div></div>
<div class="ribbon"></div>
<div class="body">
<div class="meta"><div><span>Invoice number</span><b class="mono">${esc(i.number)}</b></div><div><span>Issued</span><b>${day(i.issued_at)}</b></div><div><span>${i.period_start ? "Service period" : "Payment due"}</span><b>${i.period_start ? `${day(i.period_start)} – ${day(i.period_end!)}` : day(i.due_at)}</b></div><div class="due"><span>${i.status === "paid" ? "Amount paid" : i.status === "void" ? "Amount" : "Amount due"}</span><b>${m(i.total_paise)}</b></div></div>
<div class="parties">${party("From", "#315CF5", i.seller)}${party("Bill to", "#875CFF", i.buyer)}</div>
<div class="chips"><span class="chip">Place of supply: ${abroad ? `Outside India (${esc(country(i.buyer.country!))}), export of services` : `${esc(state(i.buyer.stateCode))} (${esc(i.buyer.stateCode)})`}</span><span class="chip c2">Currency: ${i.currency === "USD" ? "US dollars" : "Indian rupees"}</span><span class="chip c3">Due ${day(i.due_at)}</span>${i.status === "paid" && i.payment_ref ? `<span class="chip c2">Payment ref ${esc(i.payment_ref)}</span>` : ""}</div>
${i.status === "void" ? `<p class="note">Cancelled: ${esc(i.void_reason ?? "")}</p>` : ""}
<table class="lines"><tr><th>Description</th><th>SAC</th><th class="r">Qty</th><th class="r">Rate</th><th class="r">Amount</th></tr>
${i.lines.map((l) => `<tr><td>${esc(l.description)}</td><td class="mono">${esc(l.sac)}</td><td class="r">${l.quantity}</td><td class="r">${m(l.unit_paise)}</td><td class="r"><b>${m(l.amount_paise)}</b></td></tr>`).join("")}</table>
<div class="bottom"><div><div class="words"><b>Amount in words</b>${esc(inWords(i.total_paise, i.currency))}</div>
${abroad && i.seller.exportLut ? `<div class="lut">Supply meant for export under Letter of Undertaking without payment of integrated tax (IGST). LUT ARN: <b class="mono">${esc(i.seller.exportLut)}</b></div>` : ""}${stamp}</div>
<table class="totals"><tr><td>Taxable value</td><td class="r">${m(i.subtotal_paise)}</td></tr>${taxRows.map(([l, v]) => `<tr><td>${l}</td><td class="r">${m(v as number)}</td></tr>`).join("")}<tr class="grand"><td>Total</td><td class="r">${m(i.total_paise)}</td></tr></table></div>
${pay ? `<div class="pay">${pay}</div>` : ""}
</div>
<div class="foot"><span class="ty">Thank you for choosing SampMail.</span><span>Computer-generated invoice; no signature needed. Tax payable on reverse charge: No. Questions: ${esc(i.seller.email)}</span></div>
</div></body></html>`;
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
