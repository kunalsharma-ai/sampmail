"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import QRCode from "qrcode";
import { Building2, Check, Clock, Copy, CreditCard, QrCode, X } from "lucide-react";
import { useSession } from "@/lib/session";
import { useStore } from "@/lib/store";
import { api, ApiError } from "@/lib/api";
import { money } from "@/lib/money";

type Method = "online" | "upi" | "bank_transfer";
interface PaymentRow { id: string; method: Method; status: "claimed" | "confirmed" | "rejected" | "failed"; amount_paise: number; reference: string | null; note: string | null; reject_reason: string | null; created_at: string; decided_at: string | null }
interface Options {
  invoice: { id: string; number: string; status: "open" | "paid" | "void"; totalPaise: number; currency: string };
  methods: Method[];
  online: { gateway: string } | null;
  upi: { vpa: string; payee: string; uri?: string } | null;
  bank: { payee: string; email: string; details: string | null } | null;
  payments: PaymentRow[];
  waiting: boolean;
}
interface Checkout { gateway: string; key: string; orderId: string; amountPaise: number; currency: string; name: string; description: string; prefill: { name: string; email: string } }

const LABEL: Record<Method, string> = { online: "Pay online", upi: "UPI", bank_transfer: "Bank transfer" };
const ICON: Record<Method, typeof CreditCard> = { online: CreditCard, upi: QrCode, bank_transfer: Building2 };
// Razorpay's checkout script. Configurable so tests can stand in for it.
const CHECKOUT_JS = process.env.NEXT_PUBLIC_RAZORPAY_CHECKOUT_URL || "https://checkout.razorpay.com/v1/checkout.js";
const when = (s: string) => new Date(s).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });

declare global { interface Window { Razorpay?: new (o: Record<string, unknown>) => { open(): void; on(e: string, f: (r: unknown) => void): void } } }
function loadCheckout(): Promise<void> {
  if (window.Razorpay) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = CHECKOUT_JS; s.async = true;
    s.onload = () => resolve(); s.onerror = () => reject(new ApiError(0, "checkout_unavailable", "The payment page couldn't load. Check your connection, or pay by UPI or bank transfer."));
    document.head.appendChild(s);
  });
}

/** Paying one invoice: online through the gateway, UPI from a QR code, or bank transfer. */
export function PayInvoice({ invoiceId, onPaid }: { invoiceId: string; onPaid: () => void }) {
  const { orgId } = useSession();
  const { notify } = useStore();
  const [o, setO] = useState<Options | null>(null);
  const [tab, setTab] = useState<Method | null>(null);
  const [qr, setQr] = useState<string | null>(null);
  const [ref, setRef] = useState(""); const [note, setNote] = useState("");
  const [err, setErr] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const x = await api<Options>("GET", `/orgs/${orgId}/billing/invoices/${invoiceId}/payment`);
    setO(x); setTab((t) => t ?? x.methods[0] ?? null);
    if (x.upi?.uri) setQr(await QRCode.toDataURL(x.upi.uri, { margin: 1, width: 220 }));
    return x;
  }, [orgId, invoiceId]);
  useEffect(() => { void load().catch((e) => setErr(e as ApiError)); }, [load]);
  if (!o) return err ? <div role="alert" className="glass p-4 tone-danger">{err.message}</div> : null;

  const payOnline = async () => {
    setBusy(true); setErr(null);
    try {
      const c = await api<Checkout>("POST", `/orgs/${orgId}/billing/invoices/${invoiceId}/online`);
      await loadCheckout();
      const rzp = new window.Razorpay!({
        key: c.key, amount: c.amountPaise, currency: c.currency, order_id: c.orderId, name: c.name, description: c.description, prefill: c.prefill,
        theme: { color: "#315CF5" },
        modal: { ondismiss: () => setBusy(false) },
        handler: async (r: { razorpay_order_id: string; razorpay_payment_id: string; razorpay_signature: string }) => {
          try {
            const v = await api<{ paid: boolean; message: string }>("POST", `/orgs/${orgId}/billing/invoices/${invoiceId}/online/verify`, { orderId: r.razorpay_order_id, paymentId: r.razorpay_payment_id, signature: r.razorpay_signature });
            notify(v.message); await load(); if (v.paid) onPaid();
          } catch (e) { setErr(e as ApiError); } finally { setBusy(false); }
        },
      });
      rzp.on("payment.failed", () => { setErr(new ApiError(0, "payment_failed", "The payment didn't go through. Nothing was charged; try again or choose another way to pay.")); setBusy(false); });
      rzp.open();
    } catch (e) { setErr(e as ApiError); setBusy(false); }
  };

  const claim = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setErr(null);
    try {
      const r = await api<{ message: string }>("POST", `/orgs/${orgId}/billing/invoices/${invoiceId}/claim`, { method: tab, reference: ref, note: note.trim() || undefined });
      setRef(""); setNote(""); notify(r.message); await load();
    } catch (x) { setErr(x as ApiError); } finally { setBusy(false); }
  };
  const copy = (s: string, what: string) => { void navigator.clipboard?.writeText(s); notify(`${what} copied.`); };

  const history = o.payments.length > 0 && (
    <div className="grid gap-2" aria-label="Payments for this invoice">
      <b className="text-[14px]">Payments</b>
      {o.payments.map((p) => (
        <div key={p.id} className="p-3 rounded-[12px] text-[14px] flex gap-2 items-start flex-wrap" style={{ background: "var(--surface)" }}>
          {p.status === "confirmed" ? <span className="chip tone-ok"><Check size={13} /> Confirmed</span> : p.status === "claimed" ? <span className="chip tone-warn"><Clock size={13} /> Waiting for confirmation</span> : <span className="chip tone-danger"><X size={13} /> {p.status === "failed" ? "Failed" : "Not accepted"}</span>}
          <span className="flex-1 min-w-[200px]">{LABEL[p.method]} · {money(p.amount_paise, o.invoice.currency)}{p.reference && <> · ref <span className="mono">{p.reference}</span></>} · {when(p.created_at)}
            {p.reject_reason && <span className="block tone-danger text-[13px]">{p.reject_reason}</span>}</span>
        </div>
      ))}
    </div>
  );

  if (o.invoice.status !== "open") return history ? <section className="glass p-5 grid gap-3">{history}</section> : null;
  if (!o.methods.length) return <section className="glass p-5"><p className="m-0 text-[14px]">Payment details haven't been set up on this server yet. Contact SampMail billing to pay this invoice.</p></section>;

  return (
    <section className="glass p-5 grid gap-4" aria-labelledby="pay-h">
      <div className="flex items-baseline gap-3 flex-wrap"><h2 id="pay-h" className="text-[20px] font-bold m-0">Pay {money(o.invoice.totalPaise, o.invoice.currency)}</h2><span className="muted text-[14px]">Invoice <span className="mono">{o.invoice.number}</span></span></div>
      {o.waiting && <div role="status" className="p-3 rounded-[12px] text-[14px]" style={{ background: "var(--surface)" }}><Clock size={14} className="inline mr-1" />We have your payment reference and are checking it against our bank statement, usually within one working day. You don't need to pay again.</div>}
      <div role="tablist" aria-label="How to pay" className="flex gap-2 flex-wrap">
        {o.methods.map((m) => { const I = ICON[m]; return <button key={m} role="tab" aria-selected={tab === m} className={`btn btn-sm ${tab === m ? "btn-primary" : ""}`} onClick={() => { setTab(m); setErr(null); }}><I size={14} /> {LABEL[m]}</button>; })}
      </div>

      {tab === "online" && (
        <div className="grid gap-2 max-w-[560px]">
          <p className="m-0 text-[14px]">Pay by card, UPI app, net banking or wallet on Razorpay's secure page. The invoice is marked paid as soon as the payment goes through.</p>
          <div><button className="btn btn-primary" onClick={() => void payOnline()} disabled={busy}><CreditCard size={15} /> {busy ? "Opening the payment page…" : `Pay ${money(o.invoice.totalPaise, o.invoice.currency)} online`}</button></div>
        </div>
      )}

      {tab === "upi" && o.upi && (
        <div className="grid gap-4 md:grid-cols-[auto_1fr] items-start">
          {qr && <img src={qr} alt={`UPI QR code to pay ${money(o.invoice.totalPaise, o.invoice.currency)} to ${o.upi.payee}`} width={220} height={220} className="rounded-[12px] bg-white p-2" />}
          <div className="grid gap-2 text-[14px]">
            <p className="m-0">Scan with any UPI app (Google Pay, PhonePe, Paytm, BHIM or your bank's app). The amount and invoice number are filled in.</p>
            <div>UPI ID: <b className="mono">{o.upi.vpa}</b> <button type="button" className="btn btn-sm ml-1" onClick={() => copy(o.upi!.vpa, "UPI ID")}><Copy size={13} /> Copy</button></div>
            <div>Paying: <b>{o.upi.payee}</b> · Amount <b>{money(o.invoice.totalPaise, o.invoice.currency)}</b></div>
            {o.upi.uri && <a className="btn btn-sm justify-self-start md:hidden" href={o.upi.uri}>Open in a UPI app</a>}
            <ClaimForm label="UPI reference (UTR), 12 digits" hint="In your UPI app, open the payment's details: it's called UPI Ref No., UTR or Transaction ID." {...{ ref_: ref, setRef, note, setNote, err, busy, claim }} />
          </div>
        </div>
      )}

      {tab === "bank_transfer" && o.bank && (
        <div className="grid gap-2 text-[14px] max-w-[640px]">
          <p className="m-0">Transfer by NEFT, RTGS or IMPS to <b>{o.bank.payee}</b>, with the invoice number <span className="mono">{o.invoice.number}</span> as the remark.</p>
          {o.bank.details && <pre className="mono text-[13px] m-0 p-3 rounded-[12px] whitespace-pre-wrap" style={{ background: "var(--surface)" }}>{o.bank.details}</pre>}
          <ClaimForm label="Transfer reference (UTR)" hint="Your bank shows it in the transfer's details." {...{ ref_: ref, setRef, note, setNote, err, busy, claim }} />
        </div>
      )}

      {err && !err.fields.length && <div role="alert" className="text-[14px] tone-danger">{err.message}</div>}
      {history}
    </section>
  );
}

function ClaimForm({ label, hint, ref_, setRef, note, setNote, err, busy, claim }: { label: string; hint: string; ref_: string; setRef: (s: string) => void; note: string; setNote: (s: string) => void; err: ApiError | null; busy: boolean; claim: (e: FormEvent) => void }) {
  return (
    <form className="grid gap-2 mt-2" onSubmit={claim} noValidate>
      <b>Paid? Tell us the reference</b>
      <div className="field"><label htmlFor="pay-ref">{label}</label>
        <input id="pay-ref" className="input mono" value={ref_} onChange={(e) => setRef(e.target.value)} aria-invalid={!!err?.field("reference")} aria-describedby="pay-ref-hint" autoComplete="off" />
        <span id="pay-ref-hint" className={`text-[13px] ${err?.field("reference") ? "tone-danger" : "faint"}`}>{err?.field("reference") ?? hint}</span></div>
      <div className="field"><label htmlFor="pay-note">Note (optional)</label><input id="pay-note" className="input" value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. paid from our HDFC current account" /></div>
      <div><button className="btn btn-primary" disabled={busy || ref_.trim().length < 6}><Check size={15} /> I've paid</button></div>
    </form>
  );
}
