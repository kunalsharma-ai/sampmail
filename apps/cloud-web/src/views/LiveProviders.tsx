"use client";

import { useCallback, useEffect, useState } from "react";
import { ArrowDown, ArrowUp, Pencil, Plus, Server, Trash2, X } from "lucide-react";
import { useStore } from "@/lib/store";
import { api, ApiError } from "@/lib/api";
import { Toggle } from "./LiveAdmin";

export type FieldType = "text" | "number" | "select" | "ipv4" | "ipv4_list" | "ipv6" | "hostname";
export interface ProviderField { key: string; label: string; type: FieldType; required: boolean; help?: string; placeholder?: string; options?: string[] }
export interface HostingProvider {
  id: string; slug: string; name: string; active: boolean; sort: number; regions: { code: string; label: string }[]; fields: ProviderField[];
  port25: "open" | "on_request" | "blocked" | "unknown"; ptrHelp: string; notes: string; servers?: number;
}
export const PORT25: Record<HostingProvider["port25"], { label: string; tone: string; colour: string }> = {
  open: { label: "open", tone: "tone-ok", colour: "#00CFA6" },
  on_request: { label: "opened on request", tone: "tone-warn", colour: "#E7C58B" },
  blocked: { label: "blocked by default", tone: "tone-danger", colour: "#FF7185" },
  unknown: { label: "check with the provider", tone: "", colour: "var(--border)" },
};
const TYPES: [FieldType, string][] = [["text", "Text"], ["number", "Number"], ["select", "Choice"], ["ipv4", "IPv4 address"], ["ipv4_list", "List of IPv4 addresses"], ["ipv6", "IPv6 address"], ["hostname", "Host name"]];
/** Inputs SampMail understands: they fill the server's own settings and are checked before deploying. */
const STANDARD: ProviderField[] = [
  { key: "region", label: "Region", type: "select", required: true },
  { key: "additional_ipv4", label: "Additional IPv4 addresses", type: "ipv4_list", required: false, help: "Extra public addresses on the server, for IP pools." },
  { key: "ipv6", label: "IPv6 address", type: "ipv6", required: false },
  { key: "ptr", label: "Reverse DNS (PTR) name", type: "hostname", required: true, help: "Usually the host name." },
  { key: "mx", label: "MX host name", type: "hostname", required: false },
];
const MEANING: Record<string, string> = {
  region: "Where the server is", additional_ipv4: "Extra sending addresses (checked: reverse DNS, blocklists, on the server)", ipv6: "The server's IPv6 address",
  ptr: "Reverse DNS name all addresses must point back to", mx: "Name used in MX records (checked: points to the server)",
};
const blank = (): Omit<HostingProvider, "id"> => ({ slug: "", name: "", active: true, sort: 100, regions: [], fields: STANDARD.map((f) => ({ ...f })), port25: "unknown", ptrHelp: "", notes: "" });

/** Super Admin → Hosting providers: which providers the mail server wizard offers, their regions and the inputs each needs. */
export function PlatformProviders({ canEdit }: { canEdit: boolean }) {
  const { notify } = useStore();
  const [list, setList] = useState<HostingProvider[] | null>(null);
  const [edit, setEdit] = useState<(Omit<HostingProvider, "id"> & { id?: string }) | null>(null);
  const [err, setErr] = useState<ApiError | null>(null);
  const load = useCallback(async () => { try { setList(await api<HostingProvider[]>("GET", "/platform/hosting-providers")); } catch (e) { setErr(e as ApiError); } }, []);
  useEffect(() => { void load(); }, [load]);
  const toggle = async (p: HostingProvider) => {
    try { const { id, servers: _s, ...rest } = p; void _s; await api("PUT", `/platform/hosting-providers/${id}`, { ...rest, active: !p.active }); notify(`${p.name} is ${p.active ? "no longer offered" : "offered again"} in the wizard.`); await load(); }
    catch (e) { notify((e as ApiError).message); }
  };
  const remove = async (p: HostingProvider) => {
    if (!window.confirm(`Delete ${p.name}?`)) return;
    try { await api("DELETE", `/platform/hosting-providers/${p.id}`); notify(`${p.name} deleted.`); await load(); } catch (e) { notify((e as ApiError).message); }
  };
  return (
    <div className="grid gap-3 mt-4">
      <div className="flex items-center gap-3 flex-wrap">
        <p className="muted m-0 flex-1 max-w-[820px]">The providers people can choose in <b>Create a mail server</b>, each with its regions and the inputs a server there needs. Region, additional IPs, IPv6, reverse DNS and MX inputs fill the server&rsquo;s settings and are checked before deploying; add any provider-specific detail (a server ID, a project) as your own input.</p>
        {canEdit && <button className="btn btn-primary" onClick={() => { setErr(null); setEdit(blank()); }}><Plus size={16} /> Add provider</button>}
      </div>
      {err && !edit && <div role="alert" className="tone-danger">{err.message}</div>}
      {list === null ? <p className="muted" role="status">Loading…</p> : (
        <section className="grid gap-3 grid-cols-[repeat(auto-fill,minmax(320px,1fr))]">
          {list.map((p) => (
            <div key={p.id} className="glass p-4 grid gap-2 content-start" style={{ borderLeft: `3px solid ${PORT25[p.port25].colour}`, opacity: p.active ? 1 : 0.65 }}>
              <div className="flex items-center gap-2"><Server size={16} /><b className="flex-1">{p.name}</b>
                {canEdit && <Toggle small on={p.active} label={p.active ? `Stop offering ${p.name}` : `Offer ${p.name} again`} onChange={() => void toggle(p)} />}</div>
              <div className="text-[13px] muted">{p.regions.length ? `${p.regions.length} regions: ${p.regions.slice(0, 4).map((r) => r.label).join(", ")}${p.regions.length > 4 ? "…" : ""}` : "No region list"} · port 25 <span className={PORT25[p.port25].tone}>{PORT25[p.port25].label}</span></div>
              <div className="flex flex-wrap gap-1">{p.fields.map((f) => <span key={f.key} className="chip text-[11px]" title={MEANING[f.key] ?? "Provider's own detail"}>{f.label}{f.required ? " *" : ""}</span>)}</div>
              <div className="text-[12px] faint">{p.servers ? `${p.servers} server${p.servers === 1 ? "" : "s"}` : "No servers yet"} · {p.slug}</div>
              {canEdit && <div className="flex gap-2"><button className="btn btn-sm" onClick={() => { setErr(null); setEdit({ ...p }); }}><Pencil size={13} /> Edit</button>{!p.servers && <button className="btn btn-sm" onClick={() => void remove(p)}><Trash2 size={13} /> Delete</button>}</div>}
            </div>
          ))}
        </section>
      )}
      {edit && <Editor value={edit} onClose={() => setEdit(null)} onSaved={async (name) => { setEdit(null); notify(`${name} saved.`); await load(); }} />}
    </div>
  );
}

function Editor({ value, onClose, onSaved }: { value: Omit<HostingProvider, "id"> & { id?: string }; onClose: () => void; onSaved: (name: string) => void }) {
  const [p, setP] = useState(value);
  const [err, setErr] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (x: Partial<typeof p>) => setP((v) => ({ ...v, ...x }));
  const setField = (i: number, x: Partial<ProviderField>) => set({ fields: p.fields.map((f, j) => (j === i ? { ...f, ...x } : f)) });
  const move = (i: number, d: number) => { const fs = [...p.fields]; const [f] = fs.splice(i, 1); fs.splice(i + d, 0, f); set({ fields: fs }); };
  const fe = (path: string) => err?.fields.find((f) => f.field === path)?.problem;
  const Err = ({ path }: { path: string }) => (fe(path) ? <span className="text-[12px] tone-danger">{fe(path)}</span> : null);
  const missingStd = STANDARD.filter((s) => !p.fields.some((f) => f.key === s.key));
  const save = async () => {
    setBusy(true); setErr(null);
    const { id, servers: _s, ...body } = p as HostingProvider; void _s;
    const clean = { ...body, slug: body.slug || body.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40),
      fields: body.fields.map((f) => ({ ...f, help: f.help || undefined, placeholder: f.placeholder || undefined, options: f.type === "select" && f.key !== "region" ? (f.options ?? []).filter(Boolean) : undefined })) };
    try { await api(id ? "PUT" : "POST", id ? `/platform/hosting-providers/${id}` : "/platform/hosting-providers", clean); onSaved(clean.name); }
    catch (e) { setErr(e as ApiError); } finally { setBusy(false); }
  };
  return (
    <>
      <div className="scrim fade-in" onClick={onClose} />
      <div role="dialog" aria-modal="true" aria-labelledby="pv-title" className="glass glass-panel fade-in fixed z-[70] inset-x-3 top-[3vh] bottom-[3vh] mx-auto max-w-[960px] flex flex-col overflow-hidden">
        <header className="p-5 pb-3 flex items-center gap-3"><h2 id="pv-title" className="text-[21px] font-bold flex-1">{p.id ? `Edit ${value.name}` : "Add a hosting provider"}</h2><button className="btn btn-ghost" aria-label="Close" onClick={onClose}><X size={18} /></button></header>
        <div className="flex-1 overflow-auto px-5 pb-5 grid gap-5 content-start">
          <div className="grid sm:grid-cols-3 gap-3">
            <label className="grid gap-1"><b>Name</b><input id="pv-name" className="input" value={p.name} onChange={(e) => set({ name: e.target.value })} /><Err path="name" /></label>
            <label className="grid gap-1"><b>Short id</b><input id="pv-slug" className="input mono" placeholder="made from the name" value={p.slug} onChange={(e) => set({ slug: e.target.value.toLowerCase() })} /><Err path="slug" /></label>
            <label className="grid gap-1"><b>Outgoing port 25</b><select id="pv-port25" className="input" value={p.port25} onChange={(e) => set({ port25: e.target.value as HostingProvider["port25"] })}>{(Object.keys(PORT25) as HostingProvider["port25"][]).map((k) => <option key={k} value={k}>{PORT25[k].label[0].toUpperCase() + PORT25[k].label.slice(1)}</option>)}</select></label>
            <label className="grid gap-1 sm:col-span-2"><b>Where to set reverse DNS</b><input id="pv-ptr" className="input" placeholder="Control panel → server → Networking → Reverse DNS" value={p.ptrHelp} onChange={(e) => set({ ptrHelp: e.target.value })} /><Err path="ptrHelp" /></label>
            <label className="grid gap-1"><b>Order in the list</b><input id="pv-sort" className="input" inputMode="numeric" value={p.sort} onChange={(e) => set({ sort: Number(e.target.value.replace(/\D/g, "")) || 0 })} /></label>
            <label className="grid gap-1 sm:col-span-3"><b>Notes shown in the wizard</b><textarea id="pv-notes" className="input min-h-[60px]" value={p.notes} onChange={(e) => set({ notes: e.target.value })} /><Err path="notes" /></label>
            <div className="flex items-center gap-2"><Toggle on={p.active} label="Offered in the wizard" onChange={(v) => set({ active: v })} /><span className="text-[14px]">Offered in the wizard</span></div>
          </div>

          <section className="grid gap-2" aria-labelledby="pv-regions">
            <div className="flex items-center gap-2"><h3 id="pv-regions" className="font-bold flex-1">Regions</h3><button className="btn btn-sm" onClick={() => set({ regions: [...p.regions, { code: "", label: "" }] })}><Plus size={13} /> Add region</button></div>
            <Err path="regions" />
            {p.regions.length === 0 && <p className="m-0 text-[13px] muted">None: the Region input becomes free text (make it a Text input).</p>}
            <div className="grid gap-2 grid-cols-[repeat(auto-fill,minmax(280px,1fr))]">{p.regions.map((r, i) => (
              <div key={i} className="flex gap-2 items-center">
                <input aria-label={`Region ${i + 1} code`} className="input mono w-[110px]" placeholder="fsn1" value={r.code} onChange={(e) => set({ regions: p.regions.map((x, j) => (j === i ? { ...x, code: e.target.value } : x)) })} />
                <input aria-label={`Region ${i + 1} name`} className="input flex-1" placeholder="Falkenstein" value={r.label} onChange={(e) => set({ regions: p.regions.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)) })} />
                <button className="icon-btn" aria-label={`Remove region ${r.label || i + 1}`} onClick={() => set({ regions: p.regions.filter((_, j) => j !== i) })}><Trash2 size={13} /></button>
              </div>))}</div>
          </section>

          <section className="grid gap-2" aria-labelledby="pv-fields">
            <div className="flex items-center gap-2 flex-wrap"><h3 id="pv-fields" className="font-bold flex-1">Inputs in the wizard</h3>
              {missingStd.map((s) => <button key={s.key} className="btn btn-sm" onClick={() => set({ fields: [...p.fields, { ...s }] })}><Plus size={13} /> {s.label}</button>)}
              <button className="btn btn-sm" onClick={() => set({ fields: [...p.fields, { key: "", label: "", type: "text", required: false }] })}><Plus size={13} /> Own input</button>
            </div>
            <p className="m-0 text-[13px] muted">Host name, public IPv4 address and SSH details are always asked. Inputs with a meaning to SampMail are marked; others are kept with the server as the provider&rsquo;s details.</p>
            {p.fields.map((f, i) => {
              const std = !!MEANING[f.key];
              return (
                <div key={i} className="p-3 rounded-[12px] grid gap-2 sm:grid-cols-[1fr_1fr_1fr_auto]" style={{ background: "var(--surface)", borderLeft: `3px solid ${std ? "var(--accent-2)" : "var(--border)"}` }}>
                  <label className="grid gap-1 text-[13px]">Label<input className="input" value={f.label} onChange={(e) => setField(i, { label: e.target.value })} /><Err path={`fields.${i}.label`} /></label>
                  <label className="grid gap-1 text-[13px]">Key<input className="input mono" disabled={std && !!value.fields.find((x) => x.key === f.key)} placeholder="server_id" value={f.key} onChange={(e) => setField(i, { key: e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, "_") })} /><Err path={`fields.${i}.key`} /></label>
                  <label className="grid gap-1 text-[13px]">Type<select className="input" value={f.type} disabled={std && f.key !== "region"} onChange={(e) => setField(i, { type: e.target.value as FieldType })}>{TYPES.filter(([t]) => f.key !== "region" || t === "select" || t === "text").map(([t, l]) => <option key={t} value={t}>{f.key === "region" && t === "select" ? "Choice of the regions above" : l}</option>)}</select><Err path={`fields.${i}.type`} /></label>
                  <div className="flex gap-1 items-end justify-end">
                    <button className="icon-btn" aria-label={`Move ${f.label || "input"} up`} disabled={i === 0} onClick={() => move(i, -1)}><ArrowUp size={13} /></button>
                    <button className="icon-btn" aria-label={`Move ${f.label || "input"} down`} disabled={i === p.fields.length - 1} onClick={() => move(i, 1)}><ArrowDown size={13} /></button>
                    <button className="icon-btn" aria-label={`Remove ${f.label || "input"}`} onClick={() => set({ fields: p.fields.filter((_, j) => j !== i) })}><Trash2 size={13} /></button>
                  </div>
                  <label className="grid gap-1 text-[13px] sm:col-span-2">Help text<input className="input" value={f.help ?? ""} onChange={(e) => setField(i, { help: e.target.value })} /></label>
                  <label className="grid gap-1 text-[13px]">Example<input className="input" value={f.placeholder ?? ""} onChange={(e) => setField(i, { placeholder: e.target.value })} /></label>
                  <label className="flex items-center gap-2 text-[13px] self-end pb-2"><input type="checkbox" checked={f.required} onChange={(e) => setField(i, { required: e.target.checked })} /> Required</label>
                  {f.type === "select" && f.key !== "region" && <label className="grid gap-1 text-[13px] sm:col-span-4">Choices (one per line)<textarea className="input min-h-[60px]" value={(f.options ?? []).join("\n")} onChange={(e) => setField(i, { options: e.target.value.split("\n") })} /><Err path={`fields.${i}.options`} /></label>}
                  {std && <span className="text-[12px] tone-info sm:col-span-4">{MEANING[f.key]}</span>}
                </div>
              );
            })}
          </section>
          {err && <div role="alert" className="p-3 rounded-[12px] border tone-danger" style={{ borderColor: "currentColor" }}>{err.fields.length ? err.fields.map((x) => x.problem).join(" ") : err.message}</div>}
        </div>
        <footer className="p-4 flex gap-2 border-t" style={{ borderColor: "var(--border)" }}><span className="flex-1" /><button className="btn" onClick={onClose}>Cancel</button><button className="btn btn-primary" disabled={busy || !p.name.trim()} onClick={() => void save()}>{busy ? "Saving…" : "Save provider"}</button></footer>
      </div>
    </>
  );
}
