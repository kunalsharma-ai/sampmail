"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { CircleAlert, ExternalLink, Palette, Plus, Users } from "lucide-react";
import { useSession } from "@/lib/session";
import { useStore } from "@/lib/store";
import { api, ApiError } from "@/lib/api";
import { money } from "@/lib/money";

/** Live reseller tab (SampMail Cloud): apply, brand, clients with their plans and seats, and the monthly cost. */

interface Reseller { status: "pending" | "active" | "suspended"; brand_name: string; brand_colour: string; support_email: string; portal_host: string | null; applied_at: string; decided_at: string | null }
interface Price { id: string; name: string; price_paise: number; reseller_price_paise: number; price_confirmed: boolean }
interface Client {
  id: string; name: string; plan_id: string; plan_name: string; seats: number; status: "active" | "suspended" | "cancelled"; pending_plan_id: string | null; pending_seats: number | null;
  client_price_paise: number | null; reseller_price_paise: number; current_period_end: string; mailboxes: number; domains: number; sends: number; owner_email: string | null; invited_email: string | null;
}
interface Overview { reseller: Reseller | null; isClient: boolean; currency: string; prices: Price[]; minimum: { seats: number; min: number } | null; ownPlan: { status: string; plan: string; periodEnd: string }; clients: Client[] }

const day = (s: string) => new Date(s).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });
const toPaise = (s: string) => (s.trim() === "" ? null : Math.round(Number(s) * 100));

export function LiveReseller() {
  const { orgId, org } = useSession();
  const [o, setO] = useState<Overview | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(async () => {
    try { setO(await api<Overview>("GET", `/orgs/${orgId}/reseller`)); setErr(null); } catch (e) { setErr((e as ApiError).message); }
  }, [orgId]);
  useEffect(() => { void load(); }, [load]);

  if (err) return <div role="alert" className="glass p-4 mt-4 tone-danger">{err}</div>;
  if (!o) return <p className="muted mt-4">Loading…</p>;
  if (o.isClient) return null;
  if (!o.reseller) return <Apply o={o} isOwner={org?.role === "owner"} onDone={setO} />;
  const r = o.reseller;
  return (
    <div className="grid gap-4 mt-4">
      {r.status === "pending" && <div role="status" className="glass p-4 tone-warn flex gap-2"><CircleAlert size={18} className="shrink-0" />Your application to resell SampMail as “{r.brand_name}” is waiting for approval by the SampMail team. You can still change your brand below.</div>}
      {r.status === "suspended" && <div role="alert" className="glass p-4 tone-danger flex gap-2"><CircleAlert size={18} className="shrink-0" />Your reseller account is suspended, so your clients' sending is paused. Contact SampMail.</div>}
      {r.status === "active" && <Clients o={o} onChanged={load} />}
      <BrandForm r={r} onSaved={setO} />
    </div>
  );
}

function PriceTable({ prices, cur }: { prices: Price[]; cur: string }) {
  return (
    <table className="w-full text-[14px] border-collapse">
      <thead><tr className="text-left muted text-[13px]"><th className="p-2 font-semibold">Plan</th><th className="p-2 font-semibold text-right">Our list price</th><th className="p-2 font-semibold text-right">Your price from us</th></tr></thead>
      <tbody>{prices.map((p) => <tr key={p.id} className="border-t border-[var(--border)]"><td className="p-2">{p.name}{!p.price_confirmed && <span className="chip tone-warn ml-2">To be confirmed</span>}</td><td className="p-2 text-right">{money(p.price_paise, cur)}</td><td className="p-2 text-right font-semibold">{money(p.reseller_price_paise, cur)}</td></tr>)}</tbody>
    </table>
  );
}

function brandFields(f: { brandName: string; brandColour: string; supportEmail: string; portalHost: string }, setF: (x: typeof f) => void, err: ApiError | null) {
  const fe = (k: string) => err?.field(k) && <span className="text-[12px] tone-danger">{err.field(k)}</span>;
  return (
    <>
      <div className="field"><label htmlFor="rs-name">Brand name</label><input id="rs-name" className="input" value={f.brandName} onChange={(e) => setF({ ...f, brandName: e.target.value })} required />{fe("brandName")}<span className="text-[12px] faint">Your clients see this instead of SampMail on your web address and in invitations.</span></div>
      <div className="field"><label htmlFor="rs-colour">Brand colour</label><div className="flex gap-2 items-center"><input type="color" aria-label="Pick brand colour" value={f.brandColour} onChange={(e) => setF({ ...f, brandColour: e.target.value.toUpperCase() })} className="h-9 w-12 rounded-[8px] border-0 bg-transparent" /><input id="rs-colour" className="input mono w-[140px]" value={f.brandColour} onChange={(e) => setF({ ...f, brandColour: e.target.value })} /></div>{fe("brandColour")}</div>
      <div className="field"><label htmlFor="rs-support">Support email for your clients</label><input id="rs-support" type="email" className="input" value={f.supportEmail} onChange={(e) => setF({ ...f, supportEmail: e.target.value })} required />{fe("supportEmail")}</div>
      <div className="field"><label htmlFor="rs-host">Your web address (optional)</label><input id="rs-host" className="input mono" placeholder="mail.yourcompany.in" value={f.portalHost} onChange={(e) => setF({ ...f, portalHost: e.target.value })} />{fe("portalHost")}<span className="text-[12px] faint">Point it at SampMail's web app (your SampMail contact gives you the DNS record). People signing in there see your brand.</span></div>
    </>
  );
}

function Apply({ o, isOwner, onDone }: { o: Overview; isOwner: boolean; onDone: (o: Overview) => void }) {
  const { orgId, org } = useSession();
  const { notify } = useStore();
  const [f, setF] = useState({ brandName: org?.name ?? "", brandColour: "#315CF5", supportEmail: "", portalHost: "" });
  const [err, setErr] = useState<ApiError | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    try { onDone(await api<Overview>("POST", `/orgs/${orgId}/reseller`, f)); notify("Application sent. The SampMail team will review it."); } catch (e2) { setErr(e2 as ApiError); }
  };
  return (
    <div className="grid gap-4 mt-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
      <section className="glass p-5 grid gap-3 content-start">
        <b className="text-[18px] flex items-center gap-2"><Users size={18} /> Resell SampMail under your brand</b>
        <p className="text-[14px] m-0">Set up email for your own clients. You create their organisations, choose their plans and seats, and look after them. We invoice you each month at the reseller price; you bill your clients your own way.</p>
        <PriceTable prices={o.prices} cur={o.currency} />
        <p className="text-[12px] faint m-0">Per user per month{o.currency === "INR" ? ", plus GST" : ", in US dollars"}. Your own organisation needs a paid plan before you add clients.</p>
      </section>
      {isOwner ? (
        <form className="glass p-5 grid gap-3 content-start" onSubmit={submit} aria-label="Apply to resell">
          <b>Apply</b>
          {brandFields(f, setF, err)}
          {err && !err.fields.length && <div role="alert" className="tone-danger text-[14px]">{err.message}</div>}
          <div><button className="btn btn-primary">Apply to resell</button></div>
        </form>
      ) : <section className="glass p-5 muted">Only an owner of this organisation can apply.</section>}
    </div>
  );
}

function BrandForm({ r, onSaved }: { r: Reseller; onSaved: (o: Overview) => void }) {
  const { orgId } = useSession();
  const { notify } = useStore();
  const [f, setF] = useState({ brandName: r.brand_name, brandColour: r.brand_colour, supportEmail: r.support_email, portalHost: r.portal_host ?? "" });
  const [err, setErr] = useState<ApiError | null>(null);
  const save = async (e: FormEvent) => {
    e.preventDefault();
    try { onSaved(await api<Overview>("PUT", `/orgs/${orgId}/reseller`, f)); setErr(null); notify("Brand saved."); } catch (e2) { setErr(e2 as ApiError); }
  };
  return (
    <form className="glass p-5 grid gap-3 max-w-[640px]" onSubmit={save} aria-label="Your brand">
      <b className="flex items-center gap-2"><Palette size={16} /> Your brand</b>
      {brandFields(f, setF, err)}
      {err && !err.fields.length && <div role="alert" className="tone-danger text-[14px]">{err.message}</div>}
      <div><button className="btn">Save brand</button></div>
    </form>
  );
}

function MinimumBar({ seats, min }: { seats: number; min: number }) {
  const pct = Math.min(100, (seats / min) * 100);
  const ok = seats >= min;
  return (
    <section className="glass p-4 grid gap-2" aria-label="Reseller minimum">
      <div className="flex flex-wrap gap-2 items-baseline"><b className="flex-1">{ok ? "Wholesale prices apply" : `${(min - seats).toLocaleString("en-IN")} more seat${min - seats === 1 ? "" : "s"} for wholesale prices`}</b><span className="text-[14px]"><b>{seats.toLocaleString("en-IN")}</b> of {min.toLocaleString("en-IN")} client seats</span></div>
      <div className="h-2.5 rounded-full" style={{ background: "var(--surface-2)" }}><div className="h-full rounded-full" style={{ width: `${pct}%`, background: ok ? "linear-gradient(90deg, #00CFA6, #00CFE8)" : "linear-gradient(90deg, #E7C58B, #FF7185)" }} /></div>
      <span className="text-[12px] faint">{ok ? `Your active clients hold at least ${min} seats, so you're invoiced at your reseller prices.` : `Until your active clients hold ${min} seats in total, new client seats are invoiced at our list price. From then on, your reseller prices apply at each renewal.`}</span>
    </section>
  );
}

function Clients({ o, onChanged }: { o: Overview; onChanged: () => Promise<void> }) {
  const cur = o.currency;
  const tax = cur === "INR" ? " + GST" : "";
  const { selectOrg, refresh } = useSession();
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<Client | null>(null);
  const active = o.clients.filter((c) => c.status === "active");
  // Below the reseller minimum, clients are invoiced at list price until the minimum is reached.
  const below = !!o.minimum && o.minimum.seats < o.minimum.min;
  const unit = (c: Client) => (below ? o.prices.find((p) => p.id === c.plan_id)?.price_paise ?? c.reseller_price_paise : c.reseller_price_paise);
  const cost = active.reduce((a, c) => a + c.seats * unit(c), 0);
  const charged = active.reduce((a, c) => a + (c.client_price_paise ?? 0) * c.seats, 0);
  const priced = active.every((c) => c.client_price_paise !== null);
  const open = async (id: string) => { await refresh(); selectOrg(id); window.location.hash = "home"; };
  return (
    <>
      <section className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4" aria-label="Reseller summary">
        {[["Clients", String(o.clients.length)], ["Seats", active.reduce((a, c) => a + c.seats, 0).toLocaleString("en-IN")], ["Your cost a month", `${money(cost, cur)}${tax}`], ["You charge a month", priced ? money(charged, cur) : "Add your prices"]].map(([l, v]) => (
          <div key={l} className="glass p-4"><div className="text-[13px] muted">{l}</div><div className="display text-[22px] font-extrabold">{v}</div></div>
        ))}
      </section>
      {o.minimum && o.minimum.min > 0 && <MinimumBar seats={o.minimum.seats} min={o.minimum.min} />}
      {priced && active.length > 0 && <p className="text-[13px] muted m-0">Margin before tax: <b>{money(charged - cost, cur)}</b> a month. Your price per client is only your own record; SampMail never invoices your clients.</p>}
      <section className="glass p-2 scroll-x" aria-label="Clients">
        <div className="flex items-center gap-2 p-3"><b className="flex-1">Clients</b><button className="btn btn-primary btn-sm" onClick={() => { setAdding(true); setEditing(null); }}><Plus size={14} /> Add client</button></div>
        {o.clients.length === 0 ? <p className="muted px-3 pb-4 m-0">No clients yet.</p> : (
          <table className="w-full text-[14px] border-collapse min-w-[880px]">
            <thead><tr className="text-left muted text-[13px]"><th className="p-3 font-semibold">Client</th><th className="p-3 font-semibold">Plan</th><th className="p-3 font-semibold">Mailboxes</th><th className="p-3 font-semibold">Emails this period</th><th className="p-3 font-semibold text-right">Your cost</th><th className="p-3 font-semibold text-right">You charge</th><th className="p-3 font-semibold">Status</th><th className="p-3" /></tr></thead>
            <tbody>{o.clients.map((c) => (
              <tr key={c.id} className="border-t border-[var(--border)]">
                <td className="p-3"><b>{c.name}</b><div className="text-[12px] muted">{c.owner_email ?? (c.invited_email ? `Invited: ${c.invited_email}` : "No owner yet")}</div></td>
                <td className="p-3">{c.plan_name}, {c.seats} seats{c.pending_plan_id && <div className="text-[12px] tone-warn">From {day(c.current_period_end)}: {o.prices.find((p) => p.id === c.pending_plan_id)?.name}, {c.pending_seats} seats</div>}</td>
                <td className="p-3">{c.mailboxes} of {c.seats}</td>
                <td className="p-3">{c.sends.toLocaleString("en-IN")}</td>
                <td className="p-3 text-right">{money(c.seats * unit(c), cur)}</td>
                <td className="p-3 text-right">{c.client_price_paise === null ? <span className="faint">Not set</span> : money(c.seats * c.client_price_paise, cur)}</td>
                <td className="p-3"><span className={`chip ${c.status === "active" ? "tone-ok" : "tone-danger"}`}><span className="dot" />{c.status === "active" ? "Active" : "Paused"}</span></td>
                <td className="p-3 whitespace-nowrap text-right"><button className="btn btn-sm" onClick={() => { setEditing(c); setAdding(false); }}>Change</button> <button className="btn btn-sm" onClick={() => void open(c.id)}><ExternalLink size={13} /> Open</button></td>
              </tr>
            ))}</tbody>
          </table>
        )}
      </section>
      {adding && <AddClient prices={o.prices} cur={o.currency} minimum={o.minimum} onClose={() => setAdding(false)} onDone={onChanged} />}
      {editing && <EditClient key={editing.id} c={editing} prices={o.prices} cur={o.currency} onClose={() => setEditing(null)} onDone={onChanged} />}
    </>
  );
}

function AddClient({ prices, cur, minimum, onClose, onDone }: { prices: Price[]; cur: string; minimum: Overview["minimum"]; onClose: () => void; onDone: () => Promise<void> }) {
  const { orgId } = useSession();
  const { notify } = useStore();
  const [f, setF] = useState({ name: "", ownerEmail: "", planId: prices[prices.length - 1]?.id ?? "", seats: "5", price: "" });
  const [err, setErr] = useState<ApiError | null>(null);
  const [link, setLink] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const p = prices.find((x) => x.id === f.planId);
  const listNow = !!minimum && minimum.seats + (Number(f.seats) || 0) < minimum.min;
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true);
    try {
      const r = await api<{ client: { name: string }; invoice: { number: string } | null; invitation: { emailed: boolean; emailProblem: string | null; link: string | null } }>("POST", `/orgs/${orgId}/reseller/clients`, { name: f.name, ownerEmail: f.ownerEmail, planId: f.planId, seats: Number(f.seats), clientPricePaise: toPaise(f.price) });
      await onDone();
      notify(`${r.client.name} is set up${r.invoice ? `; invoice ${r.invoice.number} covers the rest of this period` : ""}.`);
      if (r.invitation.emailed) onClose(); else setLink(r.invitation.link ?? r.invitation.emailProblem);
    } catch (e2) { setErr(e2 as ApiError); } finally { setBusy(false); }
  };
  const fe = (k: string) => err?.field(k) && <span className="text-[12px] tone-danger">{err.field(k)}</span>;
  if (link) return <section className="glass p-5 grid gap-2 max-w-[640px]"><b>Send the invitation yourself</b><p className="text-[14px] m-0">The invitation couldn't be emailed. Send this link to the client's owner:</p><code className="mono text-[13px] break-all">{link}</code><div><button className="btn btn-sm" onClick={onClose}>Done</button></div></section>;
  return (
    <form className="glass p-5 grid gap-3 max-w-[640px]" onSubmit={submit} aria-label="Add client">
      <b className="text-[18px]">Add a client</b>
      <div className="field"><label htmlFor="cl-name">Client organisation</label><input id="cl-name" className="input" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} required />{fe("name")}</div>
      <div className="field"><label htmlFor="cl-owner">Owner's email</label><input id="cl-owner" type="email" className="input" value={f.ownerEmail} onChange={(e) => setF({ ...f, ownerEmail: e.target.value })} required />{fe("ownerEmail")}<span className="text-[12px] faint">They get an invitation to own the organisation. You can manage it too.</span></div>
      <div className="grid gap-3 sm:grid-cols-3">
        <div className="field"><label htmlFor="cl-plan">Plan</label><select id="cl-plan" value={f.planId} onChange={(e) => setF({ ...f, planId: e.target.value })}>{prices.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></div>
        <div className="field"><label htmlFor="cl-seats">Seats</label><input id="cl-seats" type="number" min={1} className="input" value={f.seats} onChange={(e) => setF({ ...f, seats: e.target.value })} />{fe("seats")}</div>
        <div className="field"><label htmlFor="cl-price">You charge ({cur === "USD" ? "US$" : "₹"} per seat)</label><input id="cl-price" type="number" min={0} step="0.01" className="input" value={f.price} onChange={(e) => setF({ ...f, price: e.target.value })} placeholder="Optional" /></div>
      </div>
      {p && <div className="text-[14px]">Your cost: {money((listNow ? p.price_paise : p.reseller_price_paise) * (Number(f.seats) || 0), cur)} a month{listNow ? " at list price (your clients are below the reseller minimum)" : ""}{cur === "INR" ? " plus GST" : ""}, charged now for the rest of this period and then on your monthly invoice.</div>}
      {err && !err.fields.length && <div role="alert" className="tone-danger text-[14px]">{err.message}</div>}
      <div className="flex gap-2"><button className="btn btn-primary" disabled={busy}>Create client</button><button type="button" className="btn" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

function EditClient({ c, prices, cur, onClose, onDone }: { c: Client; prices: Price[]; cur: string; onClose: () => void; onDone: () => Promise<void> }) {
  const { orgId } = useSession();
  const { notify } = useStore();
  const [f, setF] = useState({ planId: c.pending_plan_id ?? c.plan_id, seats: String(c.pending_seats ?? c.seats), price: c.client_price_paise === null ? "" : String(c.client_price_paise / 100) });
  const [err, setErr] = useState<ApiError | null>(null);
  const put = async (body: object, done: (r: { change: string; invoice: { number: string } | null }) => string) => {
    try { const r = await api<{ change: string; invoice: { number: string } | null }>("PUT", `/orgs/${orgId}/reseller/clients/${c.id}`, body); await onDone(); notify(done(r)); onClose(); } catch (e) { setErr(e as ApiError); }
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void put({ planId: f.planId, seats: Number(f.seats), clientPricePaise: toPaise(f.price) }, (r) => r.change === "upgraded" ? `Changed now${r.invoice ? `; invoice ${r.invoice.number} covers the rest of this period` : ""}.` : r.change === "scheduled" ? `The change starts on ${day(c.current_period_end)}.` : "Saved.");
  };
  const pause = () => {
    if (c.status === "active" && !window.confirm(`Pause ${c.name}? Their sending stops and they can't add mailboxes until you resume. You're still billed for their seats.`)) return;
    void put({ status: c.status === "active" ? "suspended" : "active" }, () => c.status === "active" ? `${c.name} is paused.` : `${c.name} is active again.`);
  };
  return (
    <form className="glass p-5 grid gap-3 max-w-[640px]" onSubmit={submit} aria-label={`Change ${c.name}`}>
      <b className="text-[18px]">{c.name}</b>
      <div className="grid gap-3 sm:grid-cols-3">
        <div className="field"><label htmlFor="ce-plan">Plan</label><select id="ce-plan" value={f.planId} onChange={(e) => setF({ ...f, planId: e.target.value })}>{prices.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></div>
        <div className="field"><label htmlFor="ce-seats">Seats</label><input id="ce-seats" type="number" min={Math.max(1, c.mailboxes)} className="input" value={f.seats} onChange={(e) => setF({ ...f, seats: e.target.value })} /></div>
        <div className="field"><label htmlFor="ce-price">You charge ({cur === "USD" ? "US$" : "₹"} per seat)</label><input id="ce-price" type="number" min={0} step="0.01" className="input" value={f.price} onChange={(e) => setF({ ...f, price: e.target.value })} /></div>
      </div>
      <p className="text-[13px] muted m-0">More seats or a bigger plan apply now and the rest of this period is charged; fewer seats or a smaller plan start on {day(c.current_period_end)}.</p>
      {err && <div role="alert" className="tone-danger text-[14px]">{err.message}</div>}
      <div className="flex gap-2 flex-wrap"><button className="btn btn-primary">Save</button><button type="button" className="btn" onClick={onClose}>Cancel</button><span className="flex-1" /><button type="button" className={`btn ${c.status === "active" ? "tone-danger" : ""}`} onClick={pause}>{c.status === "active" ? "Pause client" : "Resume client"}</button></div>
    </form>
  );
}
