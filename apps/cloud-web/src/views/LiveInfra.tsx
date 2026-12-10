"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Activity, Check, Cloud, FlaskConical, HeartPulse, Loader2, Plus, RefreshCw, Scaling, Trash2, X } from "lucide-react";
import { useStore } from "@/lib/store";
import { api, ApiError } from "@/lib/api";
import { Toggle } from "./LiveAdmin";

interface Provider { id: string; name: string; defaults: { region: string; size: string; image: string }; port25: string; reverseDns: string }
interface Account { id: string; name: string; provider: string; providerName: string; default_region: string; default_size: string; image: string; port25_open: boolean; port25Note: string | null; last_ok_at: string | null; last_error: string | null; machines: number }
interface Machine { id: string; account: string; provider: string; name: string; hostname: string; region: string; size: string; purpose: string; emails_per_day: number; status: string; ipv4: string | null; ipv6: string | null; server_id: string | null; server_status: string | null; policy_id: string | null; auto_deploy: boolean; log: string; error: string | null; created_at: string }
interface Policy { id: string; name: string; purpose: string; pool: string | null; account: string; hostname_pattern: string; emails_per_day: number; min_servers: number; max_servers: number; scale_up_pct: number; scale_down_pct: number; mode: "recommend" | "automatic"; enabled: boolean; last_eval: (Measure & { decision: { direction: string | null; reason: string } }) | null; last_eval_at: string | null }
interface Measure { servers: number; pending: number; draining: number; capacityPerHour: number; handedLastHour: number; backlog: number; utilisation: number | null }
interface ScaleAction { id: string; policy_id: string; direction: "up" | "down"; status: string; reason: string; detail: string | null; machine: string | null; server: string | null; created_at: string }
interface HealServer { id: string; name: string; hostname: string; org: string | null; status: string; auto_heal: boolean; last_health_at: string | null; isolated: boolean; actions_7d: number }
interface HealAction { id: string; server_id: string; hostname: string; problem: string; action: string; outcome: string; output: string; at: string }
interface Lane { name: string; servers: number; capacityPerHour: number; demandPerHour: number; utilisation: number | null; status: "ok" | "tight" | "over" | "fallback" | "idle"; note: string }
interface TwinResult { lanes: Lane[]; recommendations: string[] }
interface TwinServer { id: string; hostname: string; capacityPerHour: number; isolated?: boolean; ips: { ip: string; pool: string; status: string }[] }

const TABS = [["clouds", "Cloud machines", Cloud], ["scaling", "Auto-scaling", Scaling], ["healing", "Self-healing", HeartPulse], ["twin", "Digital twin", FlaskConical]] as const;
type Tab = (typeof TABS)[number][0];
const MSTATE: Record<string, [string, string]> = { creating: ["Creating", "tone-info"], booting: ["Booting", "tone-info"], registered: ["Mail server", "tone-ok"], failed: ["Failed", "tone-danger"], removing: ["Removing", "tone-warn"], removed: ["Removed", ""] };
const OUTCOME: Record<string, string> = { done: "tone-ok", restored: "tone-ok", isolated: "tone-warn", failed: "tone-danger", escalated: "tone-danger", skipped: "" };
const LANE: Record<Lane["status"], [string, string]> = { ok: ["Room to spare", "tone-ok"], tight: ["Tight", "tone-warn"], over: ["Over capacity", "tone-danger"], fallback: ["Falls back to shared", "tone-danger"], idle: ["Idle", ""] };
const when = (s: string | null) => (s ? new Date(s).toLocaleString() : "never");
const Err = ({ e }: { e: ApiError | null }) => e && <div role="alert" className="p-3 rounded-[12px] border tone-danger" style={{ borderColor: "currentColor" }}>{e.fields.length ? `${e.message} ${e.fields.map((x) => x.problem).join(" ")}` : e.message}</div>;

/** Platform team: cloud accounts and machines, auto-scaling, self-healing and the digital twin. */
export function PlatformInfra({ pools }: { pools?: { id: string; name: string }[] }) {
  const [tab, setTab] = useState<Tab>("clouds");
  return (
    <section className="glass p-5 mt-6 grid gap-4" aria-labelledby="infra-h">
      <div className="flex items-center gap-3 flex-wrap">
        <h2 id="infra-h" className="text-[20px] font-bold flex items-center gap-2 flex-1"><Activity size={20} /> Infrastructure</h2>
        <div role="tablist" className="flex gap-1 flex-wrap">
          {TABS.map(([k, l, I]) => <button key={k} role="tab" aria-selected={tab === k} className={`btn btn-sm ${tab === k ? "btn-primary" : ""}`} onClick={() => setTab(k)}><I size={14} /> {l}</button>)}
        </div>
      </div>
      {tab === "clouds" && <Clouds pools={pools ?? []} />}
      {tab === "scaling" && <Autoscaling pools={pools ?? []} />}
      {tab === "healing" && <Healing />}
      {tab === "twin" && <Twin />}
    </section>
  );
}

function usePools(given: { id: string; name: string }[]) {
  const [pools, setPools] = useState(given);
  useEffect(() => { if (!given.length) void api<{ id: string; name: string; org_id: string | null }[]>("GET", "/platform/pools").then((p) => setPools(p.filter((x) => !x.org_id))).catch(() => {}); }, [given]);
  return pools;
}

/* ---------------- multi-cloud ---------------- */

function Clouds({ pools: given }: { pools: { id: string; name: string }[] }) {
  const { notify } = useStore();
  const pools = usePools(given);
  const [data, setData] = useState<{ providers: Provider[]; accounts: Account[] } | null>(null);
  const [machines, setMachines] = useState<Machine[]>([]);
  const [err, setErr] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);
  const [af, setAf] = useState<{ name: string; provider: string; token: string; region: string; size: string } | null>(null);
  const [mf, setMf] = useState<{ accountId: string; name: string; hostname: string; purpose: string; emailsPerDay: number; poolId: string; autoDeploy: boolean } | null>(null);
  const [log, setLog] = useState<string | null>(null);
  const load = useCallback(async () => {
    try { setData(await api("GET", "/platform/infra/clouds")); setMachines(await api("GET", "/platform/infra/machines")); } catch (x) { setErr(x as ApiError); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  // Machines move on by themselves (booting → mail server): refresh while any is on its way.
  useEffect(() => { if (!machines.some((m) => ["creating", "booting", "removing"].includes(m.status))) return; const t = setInterval(() => void load(), 5000); return () => clearInterval(t); }, [machines, load]);
  const run = async (fn: () => Promise<unknown>, msg?: string) => {
    setErr(null); setBusy(true);
    try { const r = await fn(); notify(msg ?? (r && typeof r === "object" && "notice" in r ? String((r as { notice: string }).notice) : "Done.")); await load(); return true; } catch (x) { setErr(x as ApiError); return false; } finally { setBusy(false); }
  };
  const addAccount = (e: FormEvent) => { e.preventDefault(); if (!af) return; const { region, size, ...rest } = af; void run(() => api("POST", "/platform/infra/clouds", { ...rest, ...(region ? { region } : {}), ...(size ? { size } : {}) }), `${af.name} connected: the token works.`).then((ok) => ok && setAf(null)); };
  const addMachine = (e: FormEvent) => { e.preventDefault(); if (!mf) return; const { poolId, ...rest } = mf; void run(() => api("POST", "/platform/infra/machines", { ...rest, poolId: poolId || null })).then((ok) => ok && setMf(null)); };
  const prov = (id: string) => data?.providers.find((p) => p.id === id);

  return (
    <div className="grid gap-4">
      <p className="muted m-0 text-[14px] max-w-[860px]">Connect Hetzner Cloud, DigitalOcean or Vultr with an API token. SampMail creates machines there with its own SSH key, sets their reverse DNS, and registers them as mail servers ready for the checks and deploy. Tokens are stored encrypted and never shown again.</p>
      <Err e={err} />
      {data && data.accounts.length === 0 && !af && <p className="muted m-0">No cloud accounts yet.</p>}
      {data?.accounts.map((a) => (
        <article key={a.id} className="rounded-[16px] border border-[var(--border)] p-4 grid gap-2" style={{ background: "var(--surface)" }} aria-label={`Cloud account ${a.name}`}>
          <div className="flex items-center gap-2 flex-wrap">
            <Cloud size={16} /><b>{a.name}</b><span className="chip">{a.providerName}</span><span className="text-[13px] muted flex-1">{a.default_region} · {a.default_size} · {a.machines} machine{a.machines === 1 ? "" : "s"}</span>
            <label className="flex items-center gap-2 text-[13px]">Port 25 unblocked<Toggle small on={a.port25_open} label={`Port 25 unblocked for ${a.name}`} onChange={(v) => void run(() => api("PATCH", `/platform/infra/clouds/${a.id}`, { port25Open: v }), v ? "Marked as able to send on port 25." : "Marked as blocked on port 25.")} /></label>
            <button className="btn btn-sm" onClick={() => setMf({ accountId: a.id, name: "", hostname: "", purpose: "transactional", emailsPerDay: 50_000, poolId: "", autoDeploy: false })}><Plus size={14} /> New machine</button>
            <button className="icon-btn" aria-label={`Remove ${a.name}`} onClick={() => window.confirm(`Disconnect ${a.name}? Machines already created stay at ${a.providerName}.`) && void run(() => api("DELETE", `/platform/infra/clouds/${a.id}`), `${a.name} disconnected.`)}><Trash2 size={14} /></button>
          </div>
          {a.port25Note && <div className="text-[13px] tone-warn">{a.port25Note}</div>}
          {a.last_error && <div className="text-[13px] tone-danger">Last error: {a.last_error}</div>}
          {mf?.accountId === a.id && (
            <form onSubmit={addMachine} className="grid sm:grid-cols-3 gap-2 items-end">
              <label className="grid gap-1 text-[13px]">Name<input id="m-name" className="input" placeholder="Sending 3" value={mf.name} onChange={(e) => setMf({ ...mf, name: e.target.value })} /></label>
              <label className="grid gap-1 text-[13px]">Host name<input id="m-host" className="input mono" placeholder="mta3.mail.example.com" value={mf.hostname} onChange={(e) => setMf({ ...mf, hostname: e.target.value })} /></label>
              <label className="grid gap-1 text-[13px]">For<select id="m-purpose" className="input" value={mf.purpose} onChange={(e) => setMf({ ...mf, purpose: e.target.value })}><option value="transactional">App emails</option><option value="marketing">Campaigns</option><option value="mailboxes">Mailboxes</option><option value="all">Everything</option></select></label>
              <label className="grid gap-1 text-[13px]">Emails per day<input id="m-volume" type="number" className="input" value={mf.emailsPerDay} onChange={(e) => setMf({ ...mf, emailsPerDay: Number(e.target.value) })} /></label>
              <label className="grid gap-1 text-[13px]">Add its address to pool<select id="m-pool" className="input" value={mf.poolId} onChange={(e) => setMf({ ...mf, poolId: e.target.value })}><option value="">No pool</option>{pools.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
              <label className="flex items-center gap-2 text-[13px] pb-2"><Toggle small on={mf.autoDeploy} label="Deploy once DNS is right" onChange={(v) => setMf({ ...mf, autoDeploy: v })} /> Check and deploy by itself once its DNS points at it</label>
              <div className="flex gap-2 sm:col-span-3"><button className="btn btn-primary" disabled={busy}>{busy ? <Loader2 size={14} className="animate-spin" /> : <Plus size={14} />} Create at {a.providerName}</button><button type="button" className="btn" onClick={() => setMf(null)}>Cancel</button>
                <span className="text-[12px] muted self-center">{prov(a.provider)?.reverseDns}</span></div>
            </form>
          )}
        </article>
      ))}
      {af ? (
        <form onSubmit={addAccount} className="grid sm:grid-cols-5 gap-2 items-end">
          <label className="grid gap-1 text-[13px]">Name<input id="a-name" className="input" placeholder="Hetzner EU" value={af.name} onChange={(e) => setAf({ ...af, name: e.target.value })} /></label>
          <label className="grid gap-1 text-[13px]">Provider<select id="a-provider" className="input" value={af.provider} onChange={(e) => setAf({ ...af, provider: e.target.value })}>{data?.providers.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
          <label className="grid gap-1 text-[13px]">API token<input id="a-token" type="password" autoComplete="off" className="input mono" value={af.token} onChange={(e) => setAf({ ...af, token: e.target.value })} /></label>
          <label className="grid gap-1 text-[13px]">Region<input id="a-region" className="input mono" placeholder={prov(af.provider)?.defaults.region} value={af.region} onChange={(e) => setAf({ ...af, region: e.target.value })} /></label>
          <label className="grid gap-1 text-[13px]">Machine size<input id="a-size" className="input mono" placeholder={prov(af.provider)?.defaults.size} value={af.size} onChange={(e) => setAf({ ...af, size: e.target.value })} /></label>
          <div className="flex gap-2 sm:col-span-5"><button className="btn btn-primary" disabled={busy}>{busy ? <Loader2 size={14} className="animate-spin" /> : <Check size={14} />} Check token and connect</button><button type="button" className="btn" onClick={() => setAf(null)}>Cancel</button></div>
        </form>
      ) : <div><button className="btn" onClick={() => setAf({ name: "", provider: data?.providers[0]?.id ?? "hetzner", token: "", region: "", size: "" })}><Plus size={14} /> Connect a cloud account</button></div>}

      {machines.length > 0 && (
        <div className="scroll-x"><table className="w-full text-[13px]"><thead><tr className="text-left muted"><th>Machine</th><th>Account</th><th>Where</th><th>Address</th><th>State</th><th /></tr></thead>
          <tbody>{machines.map((m) => (
            <tr key={m.id}>
              <td><b>{m.name}</b><div className="mono faint">{m.hostname}</div></td><td>{m.account}{m.policy_id && <span className="chip tone-info ml-1">auto-scaled</span>}</td><td className="mono">{m.region} · {m.size}</td>
              <td className="mono">{m.ipv4 ?? "…"}{m.ipv6 && <div className="faint">{m.ipv6}</div>}</td>
              <td><span className={`chip ${MSTATE[m.status]?.[1] ?? ""}`}>{MSTATE[m.status]?.[0] ?? m.status}{m.server_status ? ` · ${m.server_status}` : ""}</span>{m.error && <div className="tone-danger">{m.error}</div>}</td>
              <td className="text-right whitespace-nowrap"><button className="btn btn-sm" onClick={() => setLog(log === m.id ? null : m.id)}>Log</button>
                {m.status !== "removed" && <button className="icon-btn" aria-label={`Delete ${m.hostname}`} onClick={() => window.confirm(`Delete ${m.hostname} at the provider? Its mail server is removed from SampMail.`) && void run(() => api("DELETE", `/platform/infra/machines/${m.id}`), `${m.hostname} deleted.`)}><Trash2 size={13} /></button>}</td>
            </tr>
          ))}</tbody></table>
          {log && <pre className="mono text-[12px] p-3 rounded-[12px] mt-2 whitespace-pre-wrap" style={{ background: "var(--surface)" }}>{machines.find((m) => m.id === log)?.log}</pre>}
        </div>
      )}
    </div>
  );
}

/* ---------------- auto-scaling ---------------- */

function Autoscaling({ pools: given }: { pools: { id: string; name: string }[] }) {
  const { notify } = useStore();
  const pools = usePools(given);
  const [data, setData] = useState<{ policies: Policy[]; actions: ScaleAction[] } | null>(null);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [err, setErr] = useState<ApiError | null>(null);
  const [f, setF] = useState<null | { name: string; purpose: string; poolId: string; accountId: string; hostnamePattern: string; emailsPerDay: number; minServers: number; maxServers: number; scaleUpPct: number; scaleDownPct: number; mode: string }>(null);
  const load = useCallback(async () => { try { setData(await api("GET", "/platform/infra/scaling")); setAccounts((await api<{ accounts: Account[] }>("GET", "/platform/infra/clouds")).accounts); } catch (x) { setErr(x as ApiError); } }, []);
  useEffect(() => { void load(); }, [load]);
  const run = async (fn: () => Promise<unknown>, msg?: string) => { setErr(null); try { const r = await fn(); notify(msg ?? (r && typeof r === "object" && "notice" in r ? String((r as { notice: string }).notice) : "Done.")); await load(); return true; } catch (x) { setErr(x as ApiError); return false; } };
  const create = (e: FormEvent) => { e.preventDefault(); if (!f) return; const { poolId, ...rest } = f; void run(() => api("POST", "/platform/infra/scaling", { ...rest, poolId: poolId || null }), `Policy ${f.name} created.`).then((ok) => ok && setF(null)); };
  const proposals = data?.actions.filter((a) => a.status === "proposed") ?? [];

  return (
    <div className="grid gap-4">
      <p className="muted m-0 text-[14px] max-w-[860px]">Every minute SampMail compares the mail each lane handed over in the last hour, plus anything waiting too long, with the planned capacity of its servers. Above the scale-up level it adds a machine in the policy&apos;s cloud account, and below the scale-down level it drains one it added and deletes it once it&apos;s quiet. In <b>Recommend</b> mode nothing is bought or deleted until you approve.</p>
      <Err e={err} />
      {proposals.length > 0 && (
        <div className="rounded-[16px] border p-4 grid gap-2 tone-warn" style={{ borderColor: "currentColor" }} role="region" aria-label="Waiting for approval">
          <b>Waiting for your approval</b>
          {proposals.map((a) => (
            <div key={a.id} className="flex items-center gap-2 flex-wrap text-[14px]" style={{ color: "var(--text)" }}>
              <span className={`chip ${a.direction === "up" ? "tone-info" : "tone-warn"}`}>{a.direction === "up" ? "Add a server" : "Remove a server"}</span>
              <span className="flex-1">{data?.policies.find((p) => p.id === a.policy_id)?.name}: {a.reason}</span>
              <button className="btn btn-sm btn-primary" onClick={() => void run(() => api("POST", `/platform/infra/scaling-actions/${a.id}`, { approve: true }), a.direction === "up" ? "Approved: the machine is being created." : "Approved: the server is draining.")}><Check size={13} /> Approve</button>
              <button className="btn btn-sm" onClick={() => void run(() => api("POST", `/platform/infra/scaling-actions/${a.id}`, { approve: false }), "Dismissed.")}><X size={13} /> Dismiss</button>
            </div>
          ))}
        </div>
      )}
      {data?.policies.map((p) => {
        const m = p.last_eval; const u = m?.utilisation;
        return (
          <article key={p.id} className="rounded-[16px] border border-[var(--border)] p-4 grid gap-2" style={{ background: "var(--surface)" }} aria-label={`Policy ${p.name}`}>
            <div className="flex items-center gap-2 flex-wrap">
              <Scaling size={16} /><b>{p.name}</b><span className="chip">{p.pool ? `pool ${p.pool}` : p.purpose}</span><span className="text-[13px] muted flex-1">{p.account} · {p.min_servers}–{p.max_servers} servers · up at {p.scale_up_pct}%, down at {p.scale_down_pct}% · <span className="mono">{p.hostname_pattern}</span></span>
              <select aria-label={`Mode for ${p.name}`} className="input w-auto text-[13px] py-1" value={p.mode} onChange={(e) => void run(() => api("PATCH", `/platform/infra/scaling/${p.id}`, { mode: e.target.value }), e.target.value === "automatic" ? "Automatic: it adds and removes servers by itself." : "Recommend: it asks before changing anything.")}><option value="recommend">Recommend</option><option value="automatic">Automatic</option></select>
              <Toggle small on={p.enabled} label={`${p.name} on`} onChange={(v) => void run(() => api("PATCH", `/platform/infra/scaling/${p.id}`, { enabled: v }), v ? "Policy on." : "Policy off.")} />
              <button className="btn btn-sm" onClick={() => void run(() => api("POST", `/platform/infra/scaling/${p.id}/evaluate`), "Measured now.")}><RefreshCw size={13} /> Measure now</button>
              <button className="icon-btn" aria-label={`Remove policy ${p.name}`} onClick={() => window.confirm(`Remove policy ${p.name}?`) && void run(() => api("DELETE", `/platform/infra/scaling/${p.id}`))}><Trash2 size={13} /></button>
            </div>
            {m ? (
              <div className="grid gap-1">
                <div className="h-3 rounded-full overflow-hidden relative" style={{ background: "var(--border)" }} aria-label={`Load ${u == null ? "unknown" : `${Math.round(u)}%`}`}>
                  <div className="h-full" style={{ width: `${Math.min(100, u ?? 0)}%`, background: (u ?? 0) >= p.scale_up_pct ? "var(--coral, #FF7185)" : (u ?? 0) <= p.scale_down_pct ? "var(--cyan, #00CFE8)" : "var(--mint, #00CFA6)" }} />
                  <div className="absolute top-0 h-full w-[2px]" style={{ left: `${p.scale_up_pct}%`, background: "var(--text)" }} title="scale-up level" />
                  <div className="absolute top-0 h-full w-[2px] opacity-50" style={{ left: `${p.scale_down_pct}%`, background: "var(--text)" }} title="scale-down level" />
                </div>
                <div className="text-[13px]"><b>{u == null ? "—" : `${Math.round(u)}%`}</b> <span className="muted">of {m.capacityPerHour}/hour · {m.handedLastHour} handed over in the last hour, {m.backlog} waiting · {m.servers} server{m.servers === 1 ? "" : "s"}{m.pending ? `, ${m.pending} on the way` : ""}{m.draining ? `, ${m.draining} draining` : ""} · measured {when(p.last_eval_at)}</span></div>
                <div className="text-[13px]">{m.decision.reason}</div>
              </div>
            ) : <span className="text-[13px] muted">Not measured yet.</span>}
          </article>
        );
      })}
      {f ? (
        <form onSubmit={create} className="grid sm:grid-cols-4 gap-2 items-end">
          <label className="grid gap-1 text-[13px]">Name<input id="p-name" className="input" placeholder="Transactional EU" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></label>
          <label className="grid gap-1 text-[13px]">Lane<select id="p-pool" className="input" value={f.poolId} onChange={(e) => setF({ ...f, poolId: e.target.value })}><option value="">All {f.purpose === "all" ? "sending" : f.purpose === "marketing" ? "campaign" : "app"} servers</option>{pools.map((p) => <option key={p.id} value={p.id}>Pool {p.name}</option>)}</select></label>
          <label className="grid gap-1 text-[13px]">Kind of mail<select id="p-purpose" className="input" value={f.purpose} onChange={(e) => setF({ ...f, purpose: e.target.value })}><option value="transactional">App emails</option><option value="marketing">Campaigns</option><option value="all">All sending</option></select></label>
          <label className="grid gap-1 text-[13px]">Cloud account<select id="p-account" className="input" value={f.accountId} onChange={(e) => setF({ ...f, accountId: e.target.value })}>{accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
          <label className="grid gap-1 text-[13px]">Host names<input id="p-pattern" className="input mono" placeholder="mta{n}.mail.example.com" value={f.hostnamePattern} onChange={(e) => setF({ ...f, hostnamePattern: e.target.value })} /></label>
          <label className="grid gap-1 text-[13px]">Emails per day per server<input id="p-volume" type="number" className="input" value={f.emailsPerDay} onChange={(e) => setF({ ...f, emailsPerDay: Number(e.target.value) })} /></label>
          <label className="grid gap-1 text-[13px]">Servers (min–max)<span className="flex gap-1"><input aria-label="Minimum servers" type="number" className="input" value={f.minServers} onChange={(e) => setF({ ...f, minServers: Number(e.target.value) })} /><input aria-label="Maximum servers" type="number" className="input" value={f.maxServers} onChange={(e) => setF({ ...f, maxServers: Number(e.target.value) })} /></span></label>
          <label className="grid gap-1 text-[13px]">Scale up / down at %<span className="flex gap-1"><input aria-label="Scale up at percent" type="number" className="input" value={f.scaleUpPct} onChange={(e) => setF({ ...f, scaleUpPct: Number(e.target.value) })} /><input aria-label="Scale down at percent" type="number" className="input" value={f.scaleDownPct} onChange={(e) => setF({ ...f, scaleDownPct: Number(e.target.value) })} /></span></label>
          <label className="grid gap-1 text-[13px]">Mode<select id="p-mode" className="input" value={f.mode} onChange={(e) => setF({ ...f, mode: e.target.value })}><option value="recommend">Recommend (ask me)</option><option value="automatic">Automatic</option></select></label>
          <div className="flex gap-2 sm:col-span-3"><button className="btn btn-primary">Create policy</button><button type="button" className="btn" onClick={() => setF(null)}>Cancel</button></div>
        </form>
      ) : <div><button className="btn" disabled={!accounts.length} title={accounts.length ? undefined : "Connect a cloud account first"} onClick={() => setF({ name: "", purpose: "transactional", poolId: "", accountId: accounts[0]?.id ?? "", hostnamePattern: "", emailsPerDay: 50_000, minServers: 1, maxServers: 4, scaleUpPct: 75, scaleDownPct: 25, mode: "recommend" })}><Plus size={14} /> New scaling policy</button></div>}
      {!!data?.actions.length && (
        <div className="scroll-x"><table className="w-full text-[13px]"><thead><tr className="text-left muted"><th>When</th><th>Change</th><th>Why</th><th>State</th></tr></thead>
          <tbody>{data.actions.map((a) => <tr key={a.id}><td className="whitespace-nowrap">{when(a.created_at)}</td><td>{a.direction === "up" ? `Add ${a.machine ?? "a server"}` : `Remove ${a.server ?? a.machine ?? "a server"}`}</td><td>{a.reason}{a.detail && <div className="muted">{a.detail}</div>}</td><td><span className={`chip ${a.status === "done" ? "tone-ok" : a.status === "failed" ? "tone-danger" : a.status === "proposed" ? "tone-warn" : "tone-info"}`}>{a.status}</span></td></tr>)}</tbody></table></div>
      )}
    </div>
  );
}

/* ---------------- self-healing ---------------- */

function Healing() {
  const { notify } = useStore();
  const [data, setData] = useState<{ servers: HealServer[]; actions: HealAction[]; limits: { restartsPer6h: number; queueFlushAt: number; diskFreeMinPct: number; certRenewDays: number; services: string[] } } | null>(null);
  const [err, setErr] = useState<ApiError | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const load = useCallback(async () => { try { setData(await api("GET", "/platform/infra/healing")); } catch (x) { setErr(x as ApiError); } }, []);
  useEffect(() => { void load(); }, [load]);
  const l = data?.limits;
  return (
    <div className="grid gap-4">
      {l && <p className="muted m-0 text-[14px] max-w-[860px]">After every health check SampMail fixes what it safely can: restarts a stopped {l.services.join(", ")} (at most {l.restartsPer6h} times in 6 hours), flushes a Postfix queue over {l.queueFlushAt.toLocaleString()}, frees disk below {l.diskFreeMinPct}%, and renews a certificate within {l.certRenewDays} days of expiry. A server it can&apos;t reach is taken out of sending and put back when it answers. When a fix doesn&apos;t hold, it stops and emails the platform admins.</p>}
      <Err e={err} />
      {data && (data.servers.length === 0 ? <p className="muted m-0">No deployed servers yet.</p> : (
        <div className="scroll-x"><table className="w-full text-[13px]"><thead><tr className="text-left muted"><th>Server</th><th>Owner</th><th>State</th><th>Last check</th><th>Fixes (7 days)</th><th>Self-healing</th></tr></thead>
          <tbody>{data.servers.map((s) => (
            <tr key={s.id}><td><b>{s.name}</b><div className="mono faint">{s.hostname}</div></td><td>{s.org ?? "Platform"}</td>
              <td><span className={`chip ${s.isolated ? "tone-danger" : s.status === "deployed" ? "tone-ok" : "tone-warn"}`}>{s.isolated ? "Taken out of sending" : s.status === "deployed" ? "Healthy" : "Needs attention"}</span></td>
              <td>{when(s.last_health_at)}</td><td>{s.actions_7d}</td>
              <td><Toggle small on={s.auto_heal} label={`Self-healing for ${s.hostname}`} onChange={(v) => void (async () => { try { await api("PATCH", `/platform/infra/healing/${s.id}`, { autoHeal: v }); notify(v ? `Self-healing on for ${s.hostname}.` : `Self-healing off for ${s.hostname}: problems are only reported.`); await load(); } catch (x) { setErr(x as ApiError); } })()} /></td></tr>
          ))}</tbody></table></div>
      ))}
      {data && (
        <div className="grid gap-2">
          <h3 className="text-[16px] font-bold m-0">What it did</h3>
          {data.actions.length === 0 ? <p className="muted m-0 text-[14px]">Nothing yet: every check so far was fine.</p> : data.actions.map((a) => (
            <div key={a.id} className="rounded-[12px] border border-[var(--border)] p-3 grid gap-1 text-[13px]" style={{ background: "var(--surface)" }}>
              <div className="flex items-center gap-2 flex-wrap"><span className={`chip ${OUTCOME[a.outcome] ?? ""}`}>{a.outcome}</span><b className="mono">{a.action}</b><span className="muted">on {a.hostname}</span><span className="flex-1" /><span className="faint">{when(a.at)}</span>
                {a.output && <button className="btn btn-sm" onClick={() => setOpen(open === String(a.id) ? null : String(a.id))}>Output</button>}</div>
              <div>{a.problem}</div>
              {open === String(a.id) && <pre className="mono text-[12px] p-2 rounded-[8px] whitespace-pre-wrap m-0" style={{ background: "var(--bg, transparent)" }}>{a.output}</pre>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/* ---------------- digital twin ---------------- */

function LaneBars({ r, title }: { r: TwinResult; title: string }) {
  return (
    <div className="grid gap-2 content-start" aria-label={title}>
      <h3 className="text-[15px] font-bold m-0">{title}</h3>
      {r.lanes.map((l) => {
        const pct = l.capacityPerHour > 0 ? (l.demandPerHour / l.capacityPerHour) * 100 : l.demandPerHour > 0 ? 100 : 0;
        const [label, tone] = LANE[l.status];
        return (
          <div key={l.name} className="grid gap-1 text-[13px]">
            <div className="flex items-center gap-2"><b className="mono">{l.name}</b><span className={`chip ${tone}`}>{label}</span><span className="flex-1" /><span className="muted">{l.demandPerHour.toLocaleString()}/h of {l.capacityPerHour.toLocaleString()}/h · {l.servers} server{l.servers === 1 ? "" : "s"}</span></div>
            <div className="h-2.5 rounded-full overflow-hidden" style={{ background: "var(--border)" }}><div className="h-full" style={{ width: `${Math.min(100, pct)}%`, background: l.status === "ok" ? "var(--mint, #00CFA6)" : l.status === "tight" ? "var(--gold, #E7C58B)" : l.status === "idle" ? "var(--cyan, #00CFE8)" : "var(--coral, #FF7185)" }} /></div>
            <div className="faint">{l.note}</div>
          </div>
        );
      })}
      {r.recommendations.length > 0 && <ul className="m-0 pl-5 text-[13px] grid gap-1">{r.recommendations.map((x, i) => <li key={i}>{x}</li>)}</ul>}
    </div>
  );
}

function Twin() {
  const [data, setData] = useState<{ model: { servers: TwinServer[]; lanes: { name: string }[] }; now: TwinResult; weakPoints: { server: string; hostname: string; effect: string }[] } | null>(null);
  const [err, setErr] = useState<ApiError | null>(null);
  const [sc, setSc] = useState<{ serversDown: string[]; trafficFactor: number; ipsListed: string[]; add: { pool: string; emailsPerDay: number } | null }>({ serversDown: [], trafficFactor: 1, ipsListed: [], add: null });
  const [result, setResult] = useState<TwinResult | null>(null);
  useEffect(() => { void api("GET", "/platform/infra/twin").then(setData).catch((x) => setErr(x as ApiError)); }, []);
  const simulate = async () => {
    setErr(null);
    try { const r = await api<{ after: TwinResult }>("POST", "/platform/infra/twin/simulate", { serversDown: sc.serversDown, trafficFactor: sc.trafficFactor, ipsListed: sc.ipsListed, ...(sc.add ? { addServers: [{ pool: sc.add.pool || null, emailsPerDay: sc.add.emailsPerDay }] } : {}) }); setResult(r.after); }
    catch (x) { setErr(x as ApiError); }
  };
  const toggle = (list: string[], v: string) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);
  if (!data) return <div className="grid gap-2"><Err e={err} />{!err && <p className="muted" role="status">Building the model…</p>}</div>;
  const ips = data.model.servers.flatMap((s) => s.ips.map((i) => ({ ...i, host: s.hostname })));
  return (
    <div className="grid gap-4">
      <p className="muted m-0 text-[14px] max-w-[860px]">A model of the platform&apos;s sending servers, built from SampMail&apos;s own records: each pool&apos;s busiest hour in the last 7 days against its servers&apos; planned capacity. Try a failure or growth here first; nothing on the servers changes.</p>
      <Err e={err} />
      {data.weakPoints.length > 0 && (
        <div className="rounded-[16px] border p-3 text-[13px] tone-warn" style={{ borderColor: "currentColor" }}>
          <b>Single points of failure</b>
          <ul className="m-0 mt-1 pl-5" style={{ color: "var(--text)" }}>{data.weakPoints.map((w) => <li key={w.server}><span className="mono">{w.hostname}</span>: if it fails, {w.effect}.</li>)}</ul>
        </div>
      )}
      <div className="grid lg:grid-cols-2 gap-5">
        <LaneBars r={data.now} title="Today, at the busiest hour" />
        <div className="grid gap-3 content-start">
          <h3 className="text-[15px] font-bold m-0">What if…</h3>
          <fieldset className="grid gap-1 text-[13px] border-0 p-0 m-0"><legend className="muted mb-1">These servers fail</legend>
            {data.model.servers.length === 0 ? <span className="faint">No deployed sending servers.</span> : data.model.servers.map((s) => <label key={s.id} className="flex items-center gap-2"><input type="checkbox" checked={sc.serversDown.includes(s.id)} onChange={() => setSc({ ...sc, serversDown: toggle(sc.serversDown, s.id) })} /><span className="mono">{s.hostname}</span><span className="faint">{s.isolated ? "already out of sending" : `${s.capacityPerHour}/h`}</span></label>)}
          </fieldset>
          <label className="grid gap-1 text-[13px]">Traffic: ×{sc.trafficFactor.toFixed(1)}<input type="range" min={0.5} max={5} step={0.1} value={sc.trafficFactor} onChange={(e) => setSc({ ...sc, trafficFactor: Number(e.target.value) })} /></label>
          {ips.length > 0 && <fieldset className="grid gap-1 text-[13px] border-0 p-0 m-0"><legend className="muted mb-1">These addresses get blocklisted</legend>
            {ips.map((i) => <label key={i.ip + i.pool} className="flex items-center gap-2"><input type="checkbox" checked={sc.ipsListed.includes(i.ip)} onChange={() => setSc({ ...sc, ipsListed: toggle(sc.ipsListed, i.ip) })} /><span className="mono">{i.ip}</span><span className="faint">pool {i.pool} on {i.host}</span></label>)}</fieldset>}
          <label className="flex items-center gap-2 text-[13px]"><input type="checkbox" checked={!!sc.add} onChange={(e) => setSc({ ...sc, add: e.target.checked ? { pool: data.model.lanes.find((l) => l.name !== "shared")?.name ?? "", emailsPerDay: 50_000 } : null })} /> Add a server</label>
          {sc.add && <div className="flex gap-2 text-[13px]">
            <select aria-label="Pool for the added server" className="input" value={sc.add.pool} onChange={(e) => setSc({ ...sc, add: { ...sc.add!, pool: e.target.value } })}><option value="">No pool (shared)</option>{data.model.lanes.filter((l) => l.name !== "shared").map((l) => <option key={l.name} value={l.name}>pool {l.name}</option>)}</select>
            <input aria-label="Emails per day for the added server" type="number" className="input" value={sc.add.emailsPerDay} onChange={(e) => setSc({ ...sc, add: { ...sc.add!, emailsPerDay: Number(e.target.value) } })} /></div>}
          <div><button className="btn btn-primary" onClick={() => void simulate()}><FlaskConical size={14} /> Simulate</button></div>
          {result && <LaneBars r={result} title="With these changes" />}
        </div>
      </div>
    </div>
  );
}
