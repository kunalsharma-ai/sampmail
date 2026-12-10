"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Network, Pause, Play, Plus, ShieldAlert, Trash2 } from "lucide-react";
import { useStore } from "@/lib/store";
import { useSession } from "@/lib/session";
import { api, ApiError, can, type MailModule } from "@/lib/api";

interface PoolIp { id: string; server_id: string; server_name: string; server_hostname: string; ip: string; ehlo: string; status: "active" | "paused" | "listed"; listed_on: string[]; note: string | null; deployed_at: string | null; in_use: boolean }
interface Pool { id: string; org_id: string | null; org_name: string | null; name: string; purpose: string; description: string; modules: number; ips: PoolIp[] }
interface OrgPool { id: string; name: string; purpose: string; description: string; dedicated: boolean; addresses: number }
const PURPOSE: Record<string, string> = { otp: "Sign-in codes", transactional: "App emails", marketing: "Campaigns", dedicated: "Dedicated" };
const tone = (i: PoolIp) => (i.status === "listed" ? "tone-danger" : i.status === "paused" ? "tone-warn" : i.in_use ? "tone-ok" : "tone-info");
const label = (i: PoolIp) => (i.status === "listed" ? `Blocklisted (${i.listed_on.join(", ")})` : i.status === "paused" ? "Paused" : i.in_use ? "Sending" : "Deploy server to use");

/** Platform team: IP pools on SampMail's mail servers. */
export function PlatformPools({ servers }: { servers: { id: string; name: string; hostname: string }[] }) {
  const { notify } = useStore();
  const [pools, setPools] = useState<Pool[] | null>(null);
  const [err, setErr] = useState<ApiError | null>(null);
  const [f, setF] = useState({ name: "", purpose: "transactional", description: "" });
  const [ipf, setIpf] = useState<{ pool: string; serverId: string; ip: string; ehlo: string } | null>(null);
  const load = useCallback(async () => { try { setPools(await api<Pool[]>("GET", "/platform/pools")); } catch (x) { setErr(x as ApiError); } }, []);
  useEffect(() => { void load(); }, [load]);
  const run = async (fn: () => Promise<unknown>, msg?: string) => { setErr(null); try { const r = await fn(); if (msg) notify(msg); else if (r && typeof r === "object" && "notice" in r) notify(String((r as { notice: string }).notice)); await load(); } catch (x) { setErr(x as ApiError); } };
  const create = (e: FormEvent) => { e.preventDefault(); void run(() => api("POST", "/platform/pools", f), `Pool ${f.name} created.`).then(() => setF({ name: "", purpose: "transactional", description: "" })); };
  const addIp = (e: FormEvent) => { e.preventDefault(); if (!ipf) return; void run(() => api("POST", `/platform/pools/${ipf.pool}/ips`, { serverId: ipf.serverId, ip: ipf.ip, ehlo: ipf.ehlo })).then(() => setIpf(null)); };

  return (
    <section className="glass p-5 mt-6 grid gap-4" aria-labelledby="pools-h">
      <h2 id="pools-h" className="text-[20px] font-bold flex items-center gap-2"><Network size={20} /> IP pools</h2>
      <p className="muted m-0 text-[14px] max-w-[820px]">Each message goes out from an address in its pool: the module&apos;s own pool, else the organisation&apos;s dedicated pool, else the pool for its kind (sign-in codes, app emails, campaigns). If a server doesn&apos;t answer, the next one with that pool takes the mail. Blocklisted addresses stop sending by themselves and come back once they&apos;re clean.</p>
      {err && <div role="alert" className="p-3 rounded-[12px] border tone-danger" style={{ borderColor: "currentColor" }}>{err.fields.length ? err.fields.map((x) => x.problem).join(" ") : err.message}</div>}
      {pools?.map((p) => (
        <article key={p.id} className="rounded-[16px] border border-[var(--border)] p-4 grid gap-2" style={{ background: "var(--surface)" }} aria-label={`Pool ${p.name}`}>
          <div className="flex items-center gap-2 flex-wrap">
            <b className="mono">{p.name}</b><span className="chip">{PURPOSE[p.purpose]}</span>{p.org_name && <span className="chip tone-info">{p.org_name}</span>}
            <span className="text-[13px] muted flex-1">{p.description}{p.modules ? ` · ${p.modules} module${p.modules === 1 ? "" : "s"} chose it` : ""}</span>
            <button className="btn btn-sm" onClick={() => setIpf({ pool: p.id, serverId: servers[0]?.id ?? "", ip: "", ehlo: "" })} disabled={!servers.length}><Plus size={14} /> Add address</button>
            <button className="icon-btn" aria-label={`Remove pool ${p.name}`} onClick={() => window.confirm(`Remove pool ${p.name}?`) && void run(() => api("DELETE", `/platform/pools/${p.id}`))}><Trash2 size={14} /></button>
          </div>
          {p.ips.length === 0 ? <span className="text-[13px] muted">No addresses yet: its mail goes out through any sending server.</span> : (
            <table className="w-full text-[13px]"><thead><tr className="text-left muted"><th>Address</th><th>Server</th><th>Introduces itself as</th><th>State</th><th /></tr></thead>
              <tbody>{p.ips.map((i) => (
                <tr key={i.id}><td className="mono">{i.ip}</td><td>{i.server_name}</td><td className="mono">{i.ehlo}</td>
                  <td><span className={`chip ${tone(i)}`}>{i.status === "listed" && <ShieldAlert size={12} />}{label(i)}</span>{i.note && <span className="muted"> · {i.note}</span>}</td>
                  <td className="text-right whitespace-nowrap">
                    {i.status === "paused" ? <button className="btn btn-sm" onClick={() => void run(() => api("PUT", `/platform/pools/ips/${i.id}`, { status: "active" }), `${i.ip} sends again.`)}><Play size={13} /> Resume</button>
                      : <button className="btn btn-sm" onClick={() => void run(() => api("PUT", `/platform/pools/ips/${i.id}`, { status: "paused" }), `${i.ip} paused: its mail goes through the pool's other addresses.`)}><Pause size={13} /> Pause</button>}
                    <button className="icon-btn" aria-label={`Remove ${i.ip}`} onClick={() => void run(() => api("DELETE", `/platform/pools/ips/${i.id}`), `${i.ip} removed. Deploy ${i.server_name} to drop it there.`)}><Trash2 size={13} /></button>
                  </td></tr>
              ))}</tbody></table>
          )}
          {ipf?.pool === p.id && (
            <form onSubmit={addIp} className="grid sm:grid-cols-4 gap-2 items-end">
              <label className="grid gap-1 text-[13px]">Server<select id="pool-server" className="input" value={ipf.serverId} onChange={(e) => setIpf({ ...ipf, serverId: e.target.value })}>{servers.map((s) => <option key={s.id} value={s.id}>{s.name} ({s.hostname})</option>)}</select></label>
              <label className="grid gap-1 text-[13px]">Address<input id="pool-ip" className="input mono" placeholder="203.0.113.10" value={ipf.ip} onChange={(e) => setIpf({ ...ipf, ip: e.target.value })} /></label>
              <label className="grid gap-1 text-[13px]">Reverse DNS name<input id="pool-ehlo" className="input mono" placeholder="mta1.mail.example.com" value={ipf.ehlo} onChange={(e) => setIpf({ ...ipf, ehlo: e.target.value })} /></label>
              <div className="flex gap-2"><button className="btn btn-primary">Add</button><button type="button" className="btn" onClick={() => setIpf(null)}>Cancel</button></div>
            </form>
          )}
        </article>
      ))}
      <form onSubmit={create} className="grid sm:grid-cols-[1fr_1fr_2fr_auto] gap-2 items-end">
        <label className="grid gap-1 text-[13px]">New pool name<input id="pool-name" className="input mono" placeholder="transactional" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></label>
        <label className="grid gap-1 text-[13px]">For<select id="pool-purpose" className="input" value={f.purpose} onChange={(e) => setF({ ...f, purpose: e.target.value })}>{["otp", "transactional", "marketing"].map((k) => <option key={k} value={k}>{PURPOSE[k]}</option>)}</select></label>
        <label className="grid gap-1 text-[13px]">Description<input id="pool-desc" className="input" value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></label>
        <button className="btn btn-primary"><Plus size={14} /> Create pool</button>
      </form>
    </section>
  );
}

/** Organisations: the pools they can use, and which one each module sends from. */
export function OrgPools() {
  const { orgId, org } = useSession();
  const { notify } = useStore();
  const [pools, setPools] = useState<OrgPool[]>([]);
  const [mods, setMods] = useState<MailModule[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const canSet = can(org, "modules.manage");
  const load = useCallback(async () => {
    try { setPools(await api<OrgPool[]>("GET", `/orgs/${orgId}/pools`)); setMods(await api<MailModule[]>("GET", `/orgs/${orgId}/modules`)); } catch (x) { setErr((x as ApiError).message); }
  }, [orgId]);
  useEffect(() => { void load(); }, [load]);
  if (!pools.length) return null;
  const set = async (m: MailModule, poolId: string) => {
    try { await api("PUT", `/orgs/${orgId}/modules/${m.id}/pool`, { poolId: poolId || null }); notify(`${m.name} now sends from ${pools.find((p) => p.id === poolId)?.name ?? "the default pool"}.`); await load(); } catch (x) { setErr((x as ApiError).message); }
  };
  return (
    <section className="glass p-5 mt-6 grid gap-3" aria-labelledby="opools-h">
      <h2 id="opools-h" className="text-[20px] font-bold flex items-center gap-2"><Network size={20} /> Sending addresses (IP pools)</h2>
      <div className="flex flex-wrap gap-2">{pools.map((p) => <span key={p.id} className={`chip ${p.dedicated ? "tone-info" : ""}`} title={p.description}>{p.name} · {PURPOSE[p.purpose]} · {p.addresses} address{p.addresses === 1 ? "" : "es"}</span>)}</div>
      {err && <div role="alert" className="text-[13px] tone-danger">{err}</div>}
      {mods.length > 0 && (
        <table className="w-full text-[14px]"><thead><tr className="text-left muted text-[13px]"><th>Module</th><th>Sends from</th></tr></thead>
          <tbody>{mods.map((m) => (
            <tr key={m.id}><td>{m.name} <span className="muted mono text-[12px]">{m.from_email}</span></td>
              <td><select aria-label={`Pool for ${m.name}`} className="input" disabled={!canSet} value={m.pool_id ?? ""} onChange={(e) => void set(m, e.target.value)}>
                <option value="">Default for its kind of mail</option>{pools.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select></td></tr>
          ))}</tbody></table>
      )}
    </section>
  );
}
