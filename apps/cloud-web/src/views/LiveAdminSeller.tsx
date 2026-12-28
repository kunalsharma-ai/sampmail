"use client";

import { useEffect, useState, type FormEvent } from "react";
import { api, ApiError } from "@/lib/api";
import { useStore } from "@/lib/store";

/** Super Admin → Seller and payments: what's printed on invoices, and how customers can pay them. */

interface Seller { legalName: string; gstin: string; address: string; email: string; invoicePrefix: string; bankDetails?: string | null; upiId?: string | null; lut?: string | null }
interface Settings { seller: Seller | null; razorpay: { keyId: string; webhookSecretSet: boolean } | null; webhookUrl: string | null; savedHere: boolean }
const EMPTY: Seller = { legalName: "", gstin: "", address: "", email: "", invoicePrefix: "SM", bankDetails: "", upiId: "", lut: "" };

export function SellerTab() {
  const { notify } = useStore();
  const [d, setD] = useState<Settings | null>(null);
  const [s, setS] = useState<Seller>(EMPTY);
  const [keyId, setKeyId] = useState(""); const [keySecret, setKeySecret] = useState(""); const [webhookSecret, setWebhookSecret] = useState("");
  const [errs, setErrs] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const show = (x: Settings) => { setD(x); setS({ ...EMPTY, ...x.seller }); setKeyId(x.razorpay?.keyId ?? ""); setKeySecret(""); setWebhookSecret(""); };
  const failed = (e: unknown) => { const x = e as ApiError; setErrs(x.fields?.length ? x.fields.map((f) => f.problem) : [x.message ?? "Something went wrong."]); };
  useEffect(() => { api<Settings>("GET", "/platform/billing-settings").then(show).catch(failed); }, []);

  const save = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setErrs([]);
    const { legalName, gstin, address, email, invoicePrefix, bankDetails, upiId, lut } = s;
    try {
      show(await api<Settings>("PUT", "/platform/billing-settings", { seller: { legalName, gstin, address, email, invoicePrefix, bankDetails, upiId, lut }, razorpay: keyId.trim() ? { keyId, keySecret, webhookSecret } : null }));
      notify("Seller and payment details saved.");
    } catch (x) { failed(x); } finally { setBusy(false); }
  };
  const field = (k: keyof Seller, label: string, props: { required?: boolean; type?: string; placeholder?: string } = {}) => (
    <div className="field"><label htmlFor={`sel-${k}`}>{label}</label><input id={`sel-${k}`} className="input" value={s[k] ?? ""} onChange={(e) => setS({ ...s, [k]: e.target.value })} {...props} /></div>
  );
  const secret = (id: string, label: string, value: string, set: (v: string) => void, saved: boolean) => (
    <div className="field"><label htmlFor={id}>{label}</label><input id={id} type="password" autoComplete="off" className="input" value={value} onChange={(e) => set(e.target.value)} placeholder={saved ? "Saved. Leave empty to keep it" : ""} /></div>
  );
  if (!d) return <div className="mt-4">{errs.length ? <div role="alert" className="tone-danger">{errs.join(" ")}</div> : <p className="muted">Loading…</p>}</div>;
  const sameKey = !!d.razorpay && d.razorpay.keyId === keyId.trim();
  return (
    <form className="grid gap-4 mt-4" onSubmit={save} aria-label="Seller and payments">
      {!d.seller && <div className="glass p-4 tone-warn">No invoices can be issued until these details are saved.</div>}
      {d.seller && !d.savedHere && <div className="glass p-4 text-[14px]">These details come from the server&apos;s settings file. Once you save here, only what&apos;s saved here is used.</div>}
      <div className="grid gap-4 lg:grid-cols-2">
        <section className="glass p-5 grid gap-3 content-start" aria-label="Seller on invoices">
          <b>Seller on invoices</b>
          {field("legalName", "Legal name", { required: true })}
          {field("gstin", "GSTIN", { required: true })}
          {field("address", "Address", { required: true })}
          {field("email", "Billing email", { required: true, type: "email" })}
          {field("invoicePrefix", "Invoice number starts with", { required: true })}
          {field("lut", "Export Letter of Undertaking (ARN), if you have one")}
          <p className="muted text-[13px] m-0">Changes apply to new invoices. Invoices already issued stay as they are.</p>
        </section>
        <section className="glass p-5 grid gap-3 content-start" aria-label="Ways to pay">
          <b>Ways to pay</b>
          <p className="muted text-[13px] m-0">Leave one empty to not offer it.</p>
          <div className="field"><label htmlFor="sel-bank">Bank transfer details</label><textarea id="sel-bank" className="input" rows={3} value={s.bankDetails ?? ""} onChange={(e) => setS({ ...s, bankDetails: e.target.value })} placeholder="Bank, account number, IFSC" /></div>
          {field("upiId", "UPI ID", { placeholder: "name@bank" })}
          <div className="field"><label htmlFor="sel-key">Razorpay key ID</label><input id="sel-key" className="input" value={keyId} onChange={(e) => setKeyId(e.target.value)} placeholder="rzp_live_…" /></div>
          {keyId.trim() && <>
            {secret("sel-secret", "Razorpay key secret", keySecret, setKeySecret, sameKey)}
            {secret("sel-webhook", "Razorpay webhook secret", webhookSecret, setWebhookSecret, sameKey && d.razorpay!.webhookSecretSet)}
            {d.webhookUrl && <p className="text-[13px] m-0">In Razorpay, add a webhook to <span className="mono break-all">{d.webhookUrl}</span> with the events payment.captured, order.paid and payment.failed.</p>}
          </>}
        </section>
      </div>
      {errs.length > 0 && <div role="alert" className="tone-danger">{errs.join(" ")}</div>}
      <div><button className="btn btn-primary" disabled={busy}>Save</button></div>
    </form>
  );
}
