"use client";

import { useState } from "react";
import { Building2, CreditCard, Download, FileText, Palette, Plus, Users } from "lucide-react";
import { useStore } from "@/lib/store";
import { InfoButton, SimBadge } from "@/components/InfoButton";
import { LIVE } from "@/lib/api";
import { LiveBilling } from "./LiveBilling";

type Tab = "plan" | "invoices" | "reseller";

const USAGE = [
  { label: "Mailboxes", used: 212, of: 250, unit: "" },
  { label: "Storage", used: 1.62, of: 2.5, unit: " TB" },
  { label: "Transactional emails this month", used: 1.84, of: 3, unit: " M" },
  { label: "Campaign contacts", used: 61, of: 100, unit: " K" },
  { label: "AI requests this month", used: 18.2, of: 50, unit: " K" },
];

const INVOICES = [
  { no: "SM/25-26/00412", date: "1 Dec 2026", period: "Dec 2026", amount: 62_918, status: "Paid" },
  { no: "SM/25-26/00377", date: "1 Nov 2026", period: "Nov 2026", amount: 61_446, status: "Paid" },
  { no: "SM/25-26/00341", date: "1 Oct 2026", period: "Oct 2026", amount: 58_502, status: "Paid" },
];

const CLIENTS = [
  { name: "Acme Retail Pvt Ltd", domain: "acmeretail.in", boxes: 48, plan: "Business", mrr: 11_952, status: "Active" },
  { name: "Shree Clinics", domain: "shreeclinics.com", boxes: 12, plan: "Starter", mrr: 1_188, status: "Active" },
  { name: "Northwind Logistics", domain: "northwind.co.in", boxes: 130, plan: "Business", mrr: 32_370, status: "Payment due" },
];

const inr = (n: number) => "₹" + n.toLocaleString("en-IN");

export function Billing() {
  return LIVE ? <LiveBilling /> : <DemoBilling />;
}

function DemoBilling() {
  const { notify } = useStore();
  const [tab, setTab] = useState<Tab>("plan");
  const [brand, setBrand] = useState({ name: "Acme Mail", color: "#315CF5", domain: "mail.acmeit.in" });
  const [margin, setMargin] = useState(20);
  const subtotal = 53_320;
  const gst = Math.round(subtotal * 0.18);

  return (
    <div className="max-w-[1240px] mx-auto">
      <div className="flex items-center gap-3 flex-wrap">
        <h1 className="text-[32px] font-extrabold">Billing</h1><InfoButton id="billing" /><SimBadge />
      </div>
      <p className="muted mt-1 max-w-[780px]">Your plan, what you're using, GST invoices, and reseller accounts. Prices shown are placeholders until Frequent Research confirms the price list.</p>

      <div className="tabs mt-5" role="tablist" aria-label="Billing sections">
        {([["plan", "Plan and usage"], ["invoices", "Invoices and payment"], ["reseller", "Reseller"]] as const).map(([k, l]) => <button key={k} role="tab" aria-selected={tab === k} className="tab" onClick={() => setTab(k)}>{l}</button>)}
      </div>

      {tab === "plan" && (
        <div className="grid gap-4 mt-4 lg:grid-cols-[1fr_360px]">
          <section className="glass p-5 grid gap-3 content-start">
            <h2 className="text-[18px] font-bold">This month's usage</h2>
            {USAGE.map((u) => { const pct = Math.round((u.used / u.of) * 100); return (
              <div key={u.label}>
                <div className="flex text-[14px] mb-1"><span className="flex-1 font-semibold">{u.label}</span><span className="muted">{u.used}{u.unit} of {u.of}{u.unit}</span></div>
                <div className="h-2 rounded-full" style={{ background: "var(--surface-2)" }}><div className="h-full rounded-full" style={{ width: `${pct}%`, background: pct > 80 ? "var(--warn)" : "var(--accent)" }} /></div>
                {pct > 80 && <div className="text-[12px] tone-warn mt-1">{pct}% used. Nothing stops working at 100%: we'll ask before charging for more.</div>}
              </div>
            ); })}
          </section>
          <section className="glass p-5 grid gap-3 content-start">
            <div className="text-[13px] muted">Current plan</div>
            <div className="display text-[26px] font-extrabold">Business</div>
            <div className="text-[14px]">250 mailboxes · billed monthly</div>
            <div className="p-3 rounded-[12px] text-[14px] grid gap-1" style={{ background: "var(--surface)" }}>
              <div className="flex"><span className="flex-1 muted">Subtotal</span>{inr(subtotal)}</div>
              <div className="flex"><span className="flex-1 muted">GST 18% (IGST)</span>{inr(gst)}</div>
              <div className="flex font-bold border-t border-[var(--border)] pt-1 mt-1"><span className="flex-1">Next invoice, 1 Jan</span>{inr(subtotal + gst)}</div>
            </div>
            <div className="flex gap-2 flex-wrap">
              <button className="btn btn-primary" onClick={() => notify("Prototype: plan changes arrive with billing in Phase 7.")}>Change plan</button>
              <button className="btn" onClick={() => notify("Prototype: add-ons arrive in Phase 7.")}><Plus size={15} /> Add-ons</button>
            </div>
            <p className="text-[12px] faint">Placeholder prices. No payment is taken in this prototype.</p>
          </section>
        </div>
      )}

      {tab === "invoices" && (
        <div className="grid gap-4 mt-4 lg:grid-cols-[1fr_360px]">
          <section className="glass p-5">
            <h2 className="text-[18px] font-bold mb-3 flex items-center gap-2"><FileText size={18} /> GST invoices</h2>
            <div className="scroll-x">
              <table className="w-full text-[14px] border-collapse min-w-[520px]">
                <thead><tr className="text-left muted text-[13px]"><th className="py-2 pr-3 font-semibold">Invoice</th><th className="py-2 pr-3 font-semibold">Date</th><th className="py-2 pr-3 font-semibold text-right">Amount</th><th className="py-2 pr-3 font-semibold">Status</th><th /></tr></thead>
                <tbody>
                  {INVOICES.map((i) => (
                    <tr key={i.no} className="border-t border-[var(--border)]">
                      <td className="py-2.5 pr-3 mono text-[13px]">{i.no}</td><td className="py-2.5 pr-3">{i.date}</td>
                      <td className="py-2.5 pr-3 text-right">{inr(i.amount)}</td><td className="py-2.5 pr-3"><span className="chip tone-ok">{i.status}</span></td>
                      <td className="py-2.5 text-right"><button className="icon-btn" aria-label={`Download ${i.no}`} onClick={() => notify("Prototype: PDF invoices arrive in Phase 7.")}><Download size={16} /></button></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
          <section className="glass p-5 grid gap-3 content-start">
            <h2 className="text-[18px] font-bold flex items-center gap-2"><CreditCard size={18} /> Payment and tax details</h2>
            <div className="p-3 rounded-[12px] text-[14px]" style={{ background: "var(--surface)" }}><b>UPI AutoPay</b><div className="muted text-[13px]">accounts@ handle · mandate up to ₹1,00,000</div></div>
            <div className="p-3 rounded-[12px] text-[14px]" style={{ background: "var(--surface)" }}><b>GSTIN</b><div className="muted text-[13px] mono">06AAXCF0000X1Z5 (sample)</div><div className="muted text-[13px]">Frequent Research Fieldwork Solutions Pvt Ltd, Haryana</div></div>
            <p className="text-[12px] faint">Card and UPI details are held by the payment gateway, never by SampMail.</p>
          </section>
        </div>
      )}

      {tab === "reseller" && (
        <div className="grid gap-4 mt-4">
          <section className="glass p-5">
            <div className="flex items-center gap-2 flex-wrap mb-3">
              <h2 className="text-[18px] font-bold flex-1 flex items-center gap-2"><Users size={18} /> Your clients</h2>
              <button className="btn btn-sm btn-primary" onClick={() => notify("Prototype: client onboarding arrives in Phase 7.")}><Plus size={14} /> Add client</button>
            </div>
            <div className="scroll-x">
              <table className="w-full text-[14px] border-collapse min-w-[600px]">
                <thead><tr className="text-left muted text-[13px]"><th className="py-2 pr-3 font-semibold">Client</th><th className="py-2 pr-3 font-semibold text-right">Mailboxes</th><th className="py-2 pr-3 font-semibold">Plan</th><th className="py-2 pr-3 font-semibold text-right">You bill</th><th className="py-2 font-semibold">Status</th></tr></thead>
                <tbody>
                  {CLIENTS.map((c) => (
                    <tr key={c.name} className="border-t border-[var(--border)]">
                      <td className="py-2.5 pr-3"><div className="font-semibold flex items-center gap-2"><Building2 size={15} />{c.name}</div><div className="text-[12px] muted">{c.domain}</div></td>
                      <td className="py-2.5 pr-3 text-right">{c.boxes}</td><td className="py-2.5 pr-3">{c.plan}</td>
                      <td className="py-2.5 pr-3 text-right">{inr(c.mrr)}/mo</td>
                      <td className="py-2.5"><span className={`chip ${c.status === "Active" ? "tone-ok" : "tone-warn"}`}>{c.status}</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
          <div className="grid gap-4 lg:grid-cols-2">
            <section className="glass p-5 grid gap-3 content-start">
              <h2 className="text-[18px] font-bold flex items-center gap-2"><Palette size={18} /> White label</h2>
              <label className="field"><span>Product name your clients see</span><input className="input" value={brand.name} onChange={(e) => setBrand({ ...brand, name: e.target.value })} /></label>
              <label className="field"><span>Webmail address</span><input className="input" value={brand.domain} onChange={(e) => setBrand({ ...brand, domain: e.target.value })} /></label>
              <label className="field"><span>Brand colour</span><input type="color" className="h-10 w-20 rounded-[10px] border-0 bg-transparent" value={brand.color} onChange={(e) => setBrand({ ...brand, color: e.target.value })} aria-label="Brand colour" /></label>
              <div className="p-4 rounded-[14px] flex items-center gap-3" style={{ background: "var(--surface)" }} aria-label="Branding preview">
                <span className="w-9 h-9 rounded-[10px] grid place-items-center font-bold text-white" style={{ background: brand.color }}>{brand.name.slice(0, 1) || "?"}</span>
                <div><div className="font-bold">{brand.name || "Your brand"}</div><div className="text-[12px] muted">https://{brand.domain || "mail.example.com"}</div></div>
              </div>
            </section>
            <section className="glass p-5 grid gap-3 content-start">
              <h2 className="text-[18px] font-bold">Your margin</h2>
              <p className="text-[14px] muted">You buy at the reseller price and set your own price for each client.</p>
              <label className="field"><span>Mark-up on reseller price: {margin}%</span><input type="range" min={0} max={60} value={margin} onChange={(e) => setMargin(+e.target.value)} aria-label="Mark-up percent" /></label>
              <div className="p-3 rounded-[12px] text-[14px] grid gap-1" style={{ background: "var(--surface)" }}>
                <div className="flex"><span className="flex-1 muted">Reseller cost, 190 mailboxes</span>{inr(190 * 199)}</div>
                <div className="flex"><span className="flex-1 muted">You charge clients</span>{inr(Math.round(190 * 199 * (1 + margin / 100)))}</div>
                <div className="flex font-bold border-t border-[var(--border)] pt-1 mt-1"><span className="flex-1">Your monthly margin</span><span className="tone-ok">{inr(Math.round(190 * 199 * margin / 100))}</span></div>
              </div>
              <p className="text-[12px] faint">Placeholder reseller price of ₹199 per mailbox. Clients' mail stays isolated from yours and from each other.</p>
            </section>
          </div>
        </div>
      )}
    </div>
  );
}
