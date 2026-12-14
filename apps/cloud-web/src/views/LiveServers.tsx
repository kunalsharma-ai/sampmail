"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Check, ChevronLeft, ChevronRight, CircleAlert, CircleCheck, CircleX, Copy, HeartPulse, History, Loader2, Play, Plus, Rocket, Server, ShieldCheck, Trash2, X } from "lucide-react";
import { useStore } from "@/lib/store";
import { useSession } from "@/lib/session";
import { api, ApiError, can } from "@/lib/api";
import { Toggle } from "./LiveAdmin";
import { OrgPools, PlatformPools } from "./LivePools";
import { PlatformInfra } from "./LiveInfra";
import { PORT25, type HostingProvider } from "./LiveProviders";

type Status = "draft" | "validating" | "validated" | "invalid" | "deploying" | "deployed" | "failed" | "degraded";
interface RunCheck { id: string; title: string; status: "pass" | "warn" | "fail"; message: string; fix?: string }
interface RunRow { id: string; kind: "validate" | "deploy" | "rollback" | "health"; status: "running" | "succeeded" | "failed"; config_version: number | null; checks: RunCheck[] | null; started_at: string; finished_at: string | null; log?: string }
interface Security { clamav: boolean; pop3: boolean; mtaSts: "none" | "testing" | "enforce"; dnsblChecks: boolean; backupKeepDays: number }
interface Size { cpu: number; ramGb: number; diskGb: number }
interface Recommendation { minimum: Size; recommended: Size; dns: { type: string; host: string; value: string; where: string }[]; warmup: { day: number; maxPerDay: number }[] | null; notes: string[] }
interface MailServer {
  id: string; name: string; kind: string; hosting: string; region: string; purpose: string; hostname: string; ipv4: string; ipv6: string | null;
  extra_ipv4: string[]; ptr_host: string | null; mx_host: string | null; provider_id: string | null; provider_inputs: Record<string, unknown>;
  ssh_port: number; ssh_user: string; ssh_host_fingerprint: string | null; status: Status; config_version: number; deployed_version: number | null;
  sizing: { users: number; emailsPerDay: number; storageGb: number }; domains: string[]; security: Security;
  config: { recommendation: Recommendation }; last_validation: RunCheck[] | null; validated_at: string | null;
  last_health: RunCheck[] | null; last_health_at: string | null; deployed_at: string | null;
  can_deploy: boolean; deploy_blocker: string | null; setup: { authorizedKey: string; sudoLine: string | null };
  runs?: RunRow[]; versions?: { version: number; note: string; created_at: string }[];
}

const TONE: Record<Status, string> = { draft: "", validating: "tone-info", validated: "tone-ok", invalid: "tone-danger", deploying: "tone-info", deployed: "tone-ok", failed: "tone-danger", degraded: "tone-warn" };
const LABEL: Record<Status, string> = { draft: "Not checked", validating: "Checking…", validated: "Ready to deploy", invalid: "Checks failed", deploying: "Deploying…", deployed: "Running", failed: "Deploy failed", degraded: "Needs attention" };
const KINDS = [
  ["dedicated", "Dedicated", "A server only for you, run by SampMail."], ["shared", "Shared", "Several organisations share the server."],
  ["customer_vps", "Your VPS", "A server you rent; SampMail sets it up over SSH."], ["private", "Private cloud", "Inside your own cloud account."],
  ["on_premise", "On premises", "A machine in your own office or data centre."], ["hybrid", "Hybrid", "Mailboxes here, sending elsewhere, or the other way round."],
  ["module", "Module server", "Sends for one Sampledge product only."],
] as const;
const PURPOSES = [["mailboxes", "Mailboxes", "People's email: receive, store, IMAP."], ["transactional", "App emails", "OTPs, receipts and alerts from your products."], ["marketing", "Campaigns", "Newsletters and bulk sends."], ["all", "Everything", "Mailboxes and all kinds of sending."]] as const;
const STEPS = ["Server type", "Hosting and address", "Purpose", "Users", "Volume", "Storage", "Domains", "Security", "Review", "Create"];
const when = (s: string | null) => (s ? new Date(s).toLocaleString() : "never");
const CheckIcon = ({ s }: { s: RunCheck["status"] }) => (s === "pass" ? <CircleCheck size={16} className="tone-ok" /> : s === "warn" ? <CircleAlert size={16} className="tone-warn" /> : <CircleX size={16} className="tone-danger" />);

/** Mail servers that SampMail sets up over SSH with its Ansible playbook, checks, deploys, health-checks and rolls back. */
export function LiveServers() {
  const { orgId, org, me } = useSession();
  const platform = !!me?.platformPermissions?.includes("platform.infrastructure");
  const orgOk = can(org, "servers.manage");
  const [scope, setScope] = useState<"org" | "platform">(orgOk || !platform ? "org" : "platform");
  const base = scope === "platform" ? "/platform/servers" : `/orgs/${orgId}/servers`;
  const [list, setList] = useState<MailServer[] | null>(null);
  const [err, setErr] = useState<ApiError | null>(null);
  const [wizard, setWizard] = useState(false);
  const [open, setOpen] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (scope === "org" && (!orgId || !orgOk)) return setList([]);
    try { setList(await api<MailServer[]>("GET", base)); setErr(null); } catch (x) { setErr(x as ApiError); }
  }, [base, scope, orgId, orgOk]);
  useEffect(() => { void load(); }, [load]);

  if (!orgOk && !platform) return (
    <div className="max-w-[900px] mx-auto"><h1 className="text-[32px] font-extrabold">Mail Servers</h1>
      <p className="muted">Your role ({org?.roleLabel ?? org?.role}) can&apos;t manage mail servers. Ask an owner, an admin or an Infrastructure Admin.</p></div>
  );

  return (
    <div className="max-w-[1240px] mx-auto">
      <div className="flex items-center gap-3 flex-wrap">
        <h1 className="text-[32px] font-extrabold">Mail Servers</h1>
        <span className="flex-1" />
        {platform && orgOk && (
          <div role="tablist" className="flex gap-1">
            {(["org", "platform"] as const).map((k) => <button key={k} role="tab" aria-selected={scope === k} className={`btn ${scope === k ? "btn-primary" : ""}`} onClick={() => { setScope(k); setOpen(null); setList(null); }}>{k === "org" ? org?.name ?? "This organisation" : "SampMail platform"}</button>)}
          </div>
        )}
        <button className="btn btn-primary" onClick={() => setWizard(true)}><Plus size={16} /> Create mail server</button>
      </div>
      <p className="muted mt-1 max-w-[780px]">SampMail connects to each server over SSH with its own key, checks it (DNS, reverse DNS, blocklists, port 25, operating system, resources), installs Postfix, Dovecot, Rspamd and ClamAV with its Ansible playbook, and keeps checking its health.</p>
      {err && <div role="alert" className="p-3 rounded-[12px] border tone-danger mt-3" style={{ borderColor: "currentColor" }}>{err.message}</div>}
      {list === null ? <p className="muted mt-6" role="status">Loading…</p> : list.length === 0 ? (
        <section className="glass p-8 mt-6 grid place-items-center text-center gap-2"><Server size={36} /><b>No mail servers yet</b><span className="muted">Create one with the wizard: it recommends a size, gives you the DNS records and sets the server up.</span></section>
      ) : (
        <section className="mt-6 grid gap-3 grid-cols-[repeat(auto-fill,minmax(300px,1fr))]">
          {list.map((v) => (
            <button key={v.id} onClick={() => setOpen(v.id)} className="glass lum-border p-4 grid gap-2 content-start text-left cursor-pointer" aria-label={`Open ${v.hostname}`}>
              <div className="flex items-center gap-2"><span className={`dot dot-live ${TONE[v.status]}`} /><b className="flex-1">{v.name}</b><span className={`chip ${TONE[v.status]}`}>{LABEL[v.status]}</span></div>
              <div className="text-[13px] mono">{v.hostname} · {v.ipv4}</div>
              <div className="text-[13px] muted">{KINDS.find((k) => k[0] === v.kind)?.[1]} · {v.hosting}{v.region ? ` · ${v.region}` : ""} · {PURPOSES.find((p) => p[0] === v.purpose)?.[1]}</div>
              <div className="text-[12px] faint">Plan v{v.config_version}{v.deployed_version ? ` · running v${v.deployed_version}` : ""} · health {when(v.last_health_at)}</div>
            </button>
          ))}
        </section>
      )}
      {scope === "platform" && list && <PlatformPools servers={list.filter((v) => v.purpose !== "mailboxes")} />}
      {scope === "platform" && list && <PlatformInfra />}
      {scope === "org" && orgOk && <OrgPools />}
      {wizard && <Wizard base={base} onClose={() => setWizard(false)} onCreated={(s) => { setWizard(false); void load(); setOpen(s.id); }} />}
      {open && <Detail base={base} id={open} onClose={() => { setOpen(null); void load(); }} />}
    </div>
  );
}

/* ---------------- the 10-step wizard ---------------- */

function Wizard({ base, onClose, onCreated }: { base: string; onClose: () => void; onCreated: (s: MailServer) => void }) {
  const { orgId } = useSession();
  const [s, setS] = useState(0);
  const [f, setF] = useState({
    name: "", kind: "customer_vps", hosting: "", region: "", purpose: "all", users: 50, emailsPerDay: 20000, storageGb: 10, domains: [] as string[],
    security: { clamav: true, pop3: false, mtaSts: "enforce", dnsblChecks: true, backupKeepDays: 14 } as Security, hostname: "", ipv4: "", ipv6: "", sshPort: 22, sshUser: "root",
    providerId: "" as string, providerInputs: {} as Record<string, string>,
  });
  const [providers, setProviders] = useState<HostingProvider[]>([]);
  useEffect(() => { void api<HostingProvider[]>("GET", "/hosting-providers").then((ps) => { setProviders(ps); if (ps.length) setF((x) => (x.providerId || x.hosting ? x : { ...x, providerId: ps[0].id })); }).catch(() => {}); }, []);
  const provider = providers.find((p) => p.id === f.providerId) ?? null;
  const inp = (k: string, v: string) => setF((x) => ({ ...x, providerInputs: { ...x.providerInputs, [k]: v } }));
  const [domains, setDomains] = useState<{ name: string; verified: boolean }[]>([]);
  const [plan, setPlan] = useState<Recommendation | null>(null);
  const [err, setErr] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (p: Partial<typeof f>) => setF((x) => ({ ...x, ...p }));
  const sec = (p: Partial<Security>) => set({ security: { ...f.security, ...p } });
  useEffect(() => { if (base.startsWith("/orgs/")) void api<{ name: string; verified: boolean }[]>("GET", `/orgs/${orgId}/domains`).then(setDomains).catch(() => {}); }, [base, orgId]);
  const body = () => {
    const { providerId, providerInputs, ...rest } = f;
    const base = { ...rest, name: f.name || f.hostname.split(".")[0] };
    if (!provider) return { ...base, ipv6: f.ipv6 || null, providerId: null };
    // Only the provider's own inputs go with it; an empty reverse DNS name means the host name.
    const inputs: Record<string, unknown> = {};
    for (const fd of provider.fields) {
      const v = (providerInputs[fd.key] ?? "").trim();
      if (fd.key === "ptr" && !v) { if (f.hostname) inputs.ptr = f.hostname; continue; }
      if (v) inputs[fd.key] = fd.type === "number" ? Number(v) : v;
    }
    return { ...base, hosting: "", region: "", ipv6: null, providerId, providerInputs: inputs };
  };

  const next = async () => {
    setErr(null);
    if (s === 7) { // to Review: ask the API for the plan (also validates every answer)
      setBusy(true);
      try { setPlan(await api<Recommendation>("POST", `${base}/plan`, body())); setS(8); }
      catch (x) {
        const e = x as ApiError; setErr(e);
        // A problem with the hosting answers is shown next to the input on step 2.
        if (e.fields?.some((fe) => /^(hosting|region|hostname|ipv4|ipv6|sshPort|sshUser|providerId|providerInputs\.)/.test(fe.field))) setS(1);
      } finally { setBusy(false); }
      return;
    }
    if (s === 8) {
      setBusy(true);
      try { onCreated(await api<MailServer>("POST", base, body())); } catch (x) { setErr(x as ApiError); } finally { setBusy(false); }
      return;
    }
    setS(s + 1);
  };
  const fieldErr = (k: string) => err?.field(k) && <span className="text-[12px] tone-danger">{err.field(k)}</span>;
  const Opt = ({ on, onClick, title, desc }: { on: boolean; onClick: () => void; title: string; desc: string }) => (
    <button role="radio" aria-checked={on} onClick={onClick} className="text-left p-4 rounded-[16px] border cursor-pointer"
      style={{ borderColor: on ? "var(--accent-2)" : "var(--border)", background: on ? "var(--surface-2)" : "var(--surface)" }}>
      <b className="block">{title}</b><span className="text-[13px] muted">{desc}</span>
    </button>
  );
  const Num = ({ id, label, value, onChange, hint }: { id: string; label: string; value: number; onChange: (n: number) => void; hint: string }) => (
    <label className="grid gap-1 max-w-[320px]" htmlFor={id}><b>{label}</b><input id={id} type="number" min={0} className="input" value={value} onChange={(e) => onChange(Number(e.target.value))} /><span className="text-[13px] muted">{hint}</span>{fieldErr(id)}</label>
  );

  return (
    <>
      <div className="scrim fade-in" onClick={onClose} />
      <div role="dialog" aria-modal="true" aria-labelledby="wz-title" className="glass glass-panel fade-in fixed z-[70] inset-x-3 top-[3vh] bottom-[3vh] mx-auto max-w-[860px] flex flex-col overflow-hidden">
        <header className="p-5 pb-3 flex items-center gap-3">
          <div className="dim-icon"><Server size={20} /></div>
          <div className="flex-1"><h2 id="wz-title" className="text-[21px] font-bold">Create a mail server</h2><div className="text-[13px] muted">Step {s + 1} of {STEPS.length}: {STEPS[s]}</div></div>
          <button className="btn btn-ghost" aria-label="Close" onClick={onClose}><X size={18} /></button>
        </header>
        <div className="px-5"><div className="h-1.5 rounded-full" style={{ background: "var(--surface-2)" }}><div className="h-full rounded-full" style={{ width: `${((s + 1) / STEPS.length) * 100}%`, background: "linear-gradient(90deg, var(--accent), var(--accent-2))" }} /></div></div>
        <div className="flex-1 overflow-auto p-5 grid gap-4 content-start">
          {s === 0 && <div role="radiogroup" aria-label="Server type" className="grid sm:grid-cols-2 gap-3">{KINDS.map(([k, t, d]) => <Opt key={k} on={f.kind === k} onClick={() => set({ kind: k })} title={t} desc={d} />)}</div>}
          {s === 1 && (
            <div className="grid sm:grid-cols-2 gap-3">
              <label className="grid gap-1"><b>Hosting provider</b>
                <select id="sv-provider" className="input" value={f.providerId || "other"} onChange={(e) => set({ providerId: e.target.value === "other" ? "" : e.target.value, providerInputs: {} })}>
                  {providers.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                  <option value="other">Other (type its name)</option>
                </select>{fieldErr("providerId")}</label>
              {provider ? <span className="hidden sm:block" /> : (
                <label className="grid gap-1"><b>Provider name</b><input id="sv-hosting" className="input" placeholder="Our office, Linode…" value={f.hosting} onChange={(e) => set({ hosting: e.target.value })} />{fieldErr("hosting")}</label>
              )}
              {provider && (provider.port25 !== "unknown" || provider.notes || provider.ptrHelp) && (
                <div className="sm:col-span-2 p-3 rounded-[12px] text-[13px] grid gap-1" style={{ background: "var(--surface)", borderLeft: `3px solid ${PORT25[provider.port25].colour}` }}>
                  <span><b className={PORT25[provider.port25].tone}>Port 25: {PORT25[provider.port25].label}.</b> {provider.notes}</span>
                  {provider.ptrHelp && <span className="muted">Reverse DNS at {provider.name}: {provider.ptrHelp}</span>}
                </div>
              )}
              {!provider && <label className="grid gap-1"><b>Region</b><input id="sv-region" className="input" placeholder="Mumbai" value={f.region} onChange={(e) => set({ region: e.target.value })} /></label>}
              <label className="grid gap-1"><b>Host name</b><input id="sv-hostname" className="input mono" placeholder="mx1.yourcompany.com" value={f.hostname} onChange={(e) => set({ hostname: e.target.value.trim() })} />{fieldErr("hostname")}</label>
              <label className="grid gap-1"><b>Name in SampMail</b><input id="sv-name" className="input" placeholder={f.hostname.split(".")[0] || "mx1"} value={f.name} onChange={(e) => set({ name: e.target.value })} /></label>
              <label className="grid gap-1"><b>Public IPv4 address</b><input id="sv-ipv4" className="input mono" placeholder="203.0.113.10" value={f.ipv4} onChange={(e) => set({ ipv4: e.target.value.trim() })} />{fieldErr("ipv4")}</label>
              {!provider && <label className="grid gap-1"><b>IPv6 address (optional)</b><input id="sv-ipv6" className="input mono" value={f.ipv6} onChange={(e) => set({ ipv6: e.target.value.trim() })} />{fieldErr("ipv6")}</label>}
              <label className="grid gap-1"><b>SSH port</b><input id="sv-port" type="number" className="input" value={f.sshPort} onChange={(e) => set({ sshPort: Number(e.target.value) })} /></label>
              <label className="grid gap-1"><b>SSH user</b><input id="sv-user" className="input mono" value={f.sshUser} onChange={(e) => set({ sshUser: e.target.value.trim() })} /><span className="text-[13px] muted">root, or a user with password-less sudo.</span>{fieldErr("sshUser")}</label>
              {provider && provider.fields.map((fd) => {
                const id = `sv-p-${fd.key}`;
                const v = f.providerInputs[fd.key] ?? "";
                const label = <b>{fd.label}{!fd.required && <span className="muted font-normal"> (optional)</span>}</b>;
                const hint = fd.key === "ptr" ? (fd.help ?? "") + (f.hostname ? ` Empty means ${f.hostname}.` : "") : fd.key === "mx" ? (fd.help ?? "") + (f.hostname ? ` Empty means ${f.hostname}.` : "") : fd.type === "ipv4_list" ? `${fd.help ?? ""} Separate addresses with commas or spaces.` : fd.help;
                const control = fd.type === "select"
                  ? <select id={id} className="input" value={v} onChange={(e) => inp(fd.key, e.target.value)}><option value="">Choose…</option>{(fd.key === "region" ? provider.regions.map((r) => [r.code, `${r.label} (${r.code})`] as const) : (fd.options ?? []).map((o) => [o, o] as const)).map(([val, l]) => <option key={val} value={val}>{l}</option>)}</select>
                  : <input id={id} className={`input${["ipv4_list", "ipv6", "hostname", "ipv4"].includes(fd.type) ? " mono" : ""}`} inputMode={fd.type === "number" ? "numeric" : undefined}
                      placeholder={fd.placeholder ?? (fd.type === "hostname" ? f.hostname || "mail.yourcompany.com" : fd.type === "ipv4_list" ? "203.0.113.11, 203.0.113.12" : fd.type === "ipv6" ? "2001:db8::10" : "")}
                      value={v} onChange={(e) => inp(fd.key, e.target.value)} />;
                return <label key={fd.key} className={`grid gap-1${fd.type === "ipv4_list" ? " sm:col-span-2" : ""}`} htmlFor={id}>{label}{control}{hint && <span className="text-[13px] muted">{hint.trim()}</span>}{fieldErr(`providerInputs.${fd.key}`)}</label>;
              })}
              <p className="sm:col-span-2 text-[13px] muted m-0">Use a fresh Ubuntu 22.04/24.04 or Debian 12/13 machine. SampMail makes its own SSH key for it in the last step; nothing is installed until you deploy.</p>
            </div>
          )}
          {s === 2 && <div role="radiogroup" aria-label="Purpose" className="grid sm:grid-cols-2 gap-3">{PURPOSES.map(([k, t, d]) => <Opt key={k} on={f.purpose === k} onClick={() => set({ purpose: k })} title={t} desc={d} />)}</div>}
          {s === 3 && <Num id="users" label="People with mailboxes on this server" value={f.users} onChange={(n) => set({ users: n })} hint="Use 0 for a sending-only server." />}
          {s === 4 && <Num id="emailsPerDay" label="Emails sent per day at peak" value={f.emailsPerDay} onChange={(n) => set({ emailsPerDay: n })} hint="New IP addresses need warming up; above a few thousand a day the review shows a warm-up plan." />}
          {s === 5 && <Num id="storageGb" label="Storage per mailbox (GB)" value={f.storageGb} onChange={(n) => set({ storageGb: n })} hint="Used for the disk size; each mailbox's quota is set on its own." />}
          {s === 6 && (
            <div className="grid gap-2">
              <b>Domains this server handles</b>
              {domains.length === 0 ? <span className="muted text-[14px]">{base.startsWith("/orgs/") ? "No domains yet. You can add them later." : "Platform servers serve every organisation's domains."}</span> : (
                <div className="flex flex-wrap gap-2">{domains.map((d) => {
                  const on = f.domains.includes(d.name);
                  return <button key={d.name} aria-pressed={on} className="chip cursor-pointer" style={{ borderColor: on ? "var(--accent-2)" : undefined, padding: "6px 12px" }} onClick={() => set({ domains: on ? f.domains.filter((x) => x !== d.name) : [...f.domains, d.name] })}>{on && <Check size={12} />}{d.name}{!d.verified && " (not verified)"}</button>;
                })}</div>
              )}
              {fieldErr("domains")}
            </div>
          )}
          {s === 7 && (
            <div className="grid gap-3 max-w-[560px]">
              <div className="flex items-center justify-between gap-3"><span><b>Virus scanning (ClamAV)</b><br /><span className="text-[13px] muted">Needs about 2 GB more memory.</span></span><Toggle on={f.security.clamav} label="Virus scanning" onChange={(v) => sec({ clamav: v })} /></div>
              <div className="flex items-center justify-between gap-3"><span><b>POP3</b><br /><span className="text-[13px] muted">Only for old mail apps; IMAP is always on.</span></span><Toggle on={f.security.pop3} label="POP3" onChange={(v) => sec({ pop3: v })} /></div>
              <div className="flex items-center justify-between gap-3"><span><b>Blocklist checks before deploy</b><br /><span className="text-[13px] muted">Looks the IP up on public spam blocklists.</span></span><Toggle on={f.security.dnsblChecks} label="Blocklist checks" onChange={(v) => sec({ dnsblChecks: v })} /></div>
              <label className="grid gap-1"><b>MTA-STS</b><select id="sv-mtasts" className="input" value={f.security.mtaSts} onChange={(e) => sec({ mtaSts: e.target.value as Security["mtaSts"] })}><option value="enforce">Enforce: other servers must use TLS</option><option value="testing">Testing: report only</option><option value="none">Off</option></select></label>
              <label className="grid gap-1"><b>Keep backups for (days)</b><input id="sv-backup" type="number" className="input" value={f.security.backupKeepDays} onChange={(e) => sec({ backupKeepDays: Number(e.target.value) })} /></label>
            </div>
          )}
          {s === 8 && plan && (
            <div className="grid gap-4">
              <div className="grid sm:grid-cols-2 gap-3">
                {(["minimum", "recommended"] as const).map((k) => (
                  <div key={k} className="glass p-4"><div className="text-[13px] muted">{k === "minimum" ? "Minimum" : "Recommended"}</div>
                    <div className="text-[22px] font-bold">{plan[k].cpu} CPU · {plan[k].ramGb} GB RAM · {plan[k].diskGb} GB disk</div></div>
                ))}
              </div>
              <div><b>DNS records to add</b>
                <div className="scroll-x mt-2"><table className="w-full text-[13px]"><thead><tr className="text-left muted"><th>Type</th><th>Host</th><th>Value</th><th>Where</th></tr></thead>
                  <tbody>{plan.dns.map((r, i) => <tr key={i}><td>{r.type}</td><td className="mono">{r.host}</td><td className="mono break-all">{r.value}</td><td className="muted">{r.where}</td></tr>)}</tbody></table></div>
              </div>
              {plan.warmup && <div><b>IP warm-up</b><div className="flex flex-wrap gap-2 mt-2">{plan.warmup.map((w) => <span key={w.day} className="chip">Day {w.day}: {w.maxPerDay.toLocaleString()}</span>)}</div></div>}
              {plan.notes.length > 0 && <ul className="m-0 pl-5 text-[14px] grid gap-1">{plan.notes.map((n) => <li key={n}>{n}</li>)}</ul>}
            </div>
          )}
          {err && !err.fields.length && <div role="alert" className="p-3 rounded-[12px] border tone-danger" style={{ borderColor: "currentColor" }}>{err.message}</div>}
          {err && err.fields.length > 0 && <div role="alert" className="p-3 rounded-[12px] border tone-danger" style={{ borderColor: "currentColor" }}>{s === 1 ? "Please fix the highlighted answers." : err.fields.map((x) => `${x.field}: ${x.problem}`).join(" · ")}</div>}
        </div>
        <footer className="p-4 flex items-center gap-2 border-t" style={{ borderColor: "var(--border)" }}>
          <button className="btn" disabled={s === 0 || busy} onClick={() => setS(s - 1)}><ChevronLeft size={16} /> Back</button>
          <span className="flex-1" />
          <button className="btn btn-primary" disabled={busy} onClick={() => void next()}>
            {busy ? <Loader2 size={16} className="animate-spin" /> : s === 8 ? <Plus size={16} /> : <ChevronRight size={16} />}{s === 7 ? "Review" : s === 8 ? "Create server" : "Next"}
          </button>
        </footer>
      </div>
    </>
  );
}

/* ---------------- one server: setup key, checks, deploy, health, versions ---------------- */

function Detail({ base, id, onClose }: { base: string; id: string; onClose: () => void }) {
  const { notify } = useStore();
  const [s, setS] = useState<MailServer | null>(null);
  const [run, setRun] = useState<RunRow | null>(null);
  const [err, setErr] = useState<ApiError | null>(null);
  const logRef = useRef<HTMLPreElement>(null);
  const [labels, setLabels] = useState<Record<string, string>>({});
  useEffect(() => { void api<HostingProvider[]>("GET", "/hosting-providers").then((ps) => setLabels(Object.fromEntries(ps.flatMap((p) => p.fields.map((f) => [`${p.id}:${f.key}`, f.label]))))).catch(() => {}); }, []);
  const load = useCallback(async () => { try { setS(await api<MailServer>("GET", `${base}/${id}`)); } catch (x) { setErr(x as ApiError); } }, [base, id]);
  useEffect(() => { void load(); }, [load]);
  // Follow the open run until it finishes.
  useEffect(() => {
    if (!run || run.status !== "running") return;
    const t = window.setTimeout(async () => {
      try {
        const r = await api<RunRow>("GET", `${base}/${id}/runs/${run.id}`); setRun(r);
        if (r.status !== "running") { void load(); notify(`${r.kind === "validate" ? "Checks" : r.kind === "health" ? "Health check" : "Deploy"} ${r.status === "succeeded" ? "finished" : "failed"}.`); }
      } catch (x) { setErr(x as ApiError); }
    }, 1500);
    return () => window.clearTimeout(t);
  }, [run, base, id, load, notify]);
  useEffect(() => { logRef.current?.scrollTo(0, logRef.current.scrollHeight); }, [run?.log]);

  const start = async (path: string) => {
    setErr(null);
    try { const r = await api<RunRow>("POST", `${base}/${id}/${path}`); setRun({ ...r, status: "running", checks: null, log: "" }); void load(); } catch (x) { setErr(x as ApiError); }
  };
  const openRun = async (r: RunRow) => { try { setRun(await api<RunRow>("GET", `${base}/${id}/runs/${r.id}`)); } catch (x) { setErr(x as ApiError); } };
  const remove = async () => {
    if (!s || !window.confirm(`Stop managing ${s.hostname}? Nothing on the machine is changed.`)) return;
    try { const r = await api<{ notice: string }>("DELETE", `${base}/${id}`); notify(r.notice); onClose(); } catch (x) { setErr(x as ApiError); }
  };
  const copy = (v: string) => { void navigator.clipboard?.writeText(v); notify("Copied."); };
  const busy = s?.status === "validating" || s?.status === "deploying" || run?.status === "running";
  const lastChecks = run?.checks ?? (s?.last_validation ?? null);

  return (
    <>
      <div className="scrim fade-in" onClick={onClose} />
      <div role="dialog" aria-modal="true" aria-labelledby="sd-title" className="glass glass-panel fade-in fixed z-[70] inset-x-3 top-[3vh] bottom-[3vh] mx-auto max-w-[980px] flex flex-col overflow-hidden">
        <header className="p-5 pb-3 flex items-center gap-3">
          <div className="dim-icon"><Server size={20} /></div>
          <div className="flex-1"><h2 id="sd-title" className="text-[21px] font-bold">{s?.name ?? "Mail server"}</h2><div className="text-[13px] mono muted">{s ? `${s.hostname} · ${s.ipv4}` : ""}</div></div>
          {s && <span className={`chip ${TONE[s.status]}`}>{LABEL[s.status]}</span>}
          <button className="btn btn-ghost" aria-label="Close" onClick={onClose}><X size={18} /></button>
        </header>
        {!s ? <p className="p-5 muted">Loading…</p> : (
          <div className="flex-1 overflow-auto p-5 grid gap-5 content-start">
            {err && <div role="alert" className="p-3 rounded-[12px] border tone-danger" style={{ borderColor: "currentColor" }}>{err.message}</div>}
            <section className="glass p-4 grid gap-2">
              <h3 className="font-bold flex items-center gap-2"><ShieldCheck size={18} /> 1. Let SampMail in</h3>
              <p className="text-[14px] m-0">Add SampMail&apos;s key for this server to <span className="mono">~{s.ssh_user === "root" ? "root" : s.ssh_user}/.ssh/authorized_keys</span> on {s.hostname}:</p>
              <div className="flex gap-2 items-start"><code className="mono text-[12px] break-all flex-1 p-2 rounded-[10px]" style={{ background: "var(--surface-2)" }} data-testid="ssh-key">{s.setup.authorizedKey}</code><button className="btn" onClick={() => copy(s.setup.authorizedKey)}><Copy size={14} /> Copy</button></div>
              {s.setup.sudoLine && <p className="text-[13px] muted m-0">And in /etc/sudoers.d/sampmail: <span className="mono">{s.setup.sudoLine}</span></p>}
              {s.ssh_host_fingerprint && <p className="text-[13px] muted m-0">Server key pinned: <span className="mono">{s.ssh_host_fingerprint}</span></p>}
            </section>
            <section className="glass p-4 grid gap-1 text-[14px]" aria-label="Hosting">
              <h3 className="font-bold">Hosting</h3>
              <div>{s.hosting}{s.region ? ` · ${s.region}` : ""}</div>
              <div className="mono text-[13px]">{s.ipv4}{s.extra_ipv4?.length ? ` + ${s.extra_ipv4.join(", ")}` : ""}{s.ipv6 ? ` · ${s.ipv6}` : ""}</div>
              <div className="text-[13px] muted">Reverse DNS: <span className="mono">{s.ptr_host ?? s.hostname}</span> · MX host: <span className="mono">{s.mx_host ?? s.hostname}</span></div>
              {Object.entries(s.provider_inputs ?? {}).filter(([k]) => k !== "region").map(([k, v]) => <div key={k} className="text-[13px] muted">{labels[`${s.provider_id}:${k}`] ?? k.replace(/_/g, " ")}: <span className="mono">{String(v)}</span></div>)}
            </section>
            <section className="glass p-4 grid gap-3">
              <div className="flex items-center gap-2 flex-wrap">
                <h3 className="font-bold flex-1">2. Check, deploy and watch</h3>
                <button className="btn" disabled={busy} onClick={() => void start("validate")}><Play size={14} /> Run checks</button>
                <button className="btn btn-primary" disabled={busy || !s.can_deploy} title={s.deploy_blocker ?? undefined} onClick={() => void start("deploy")}><Rocket size={14} /> Deploy v{s.config_version}</button>
                <button className="btn" disabled={busy || !["deployed", "degraded"].includes(s.status)} onClick={() => void start("health")}><HeartPulse size={14} /> Health check</button>
              </div>
              {s.deploy_blocker && !busy && <p className="text-[13px] muted m-0">{s.deploy_blocker}</p>}
              {lastChecks && lastChecks.length > 0 && (
                <ul className="m-0 p-0 list-none grid gap-1.5" aria-label="Checks">
                  {lastChecks.map((c) => <li key={c.id} className="flex gap-2 items-start text-[14px]"><CheckIcon s={c.status} /><span><b>{c.title}</b>: {c.message}{c.fix && <span className="block text-[13px] muted">Fix: {c.fix}</span>}</span></li>)}
                </ul>
              )}
              {run && (
                <div className="grid gap-1">
                  <div className="text-[13px] muted flex items-center gap-2">{run.status === "running" && <Loader2 size={14} className="animate-spin" />}{run.kind} · {run.status}{run.finished_at ? ` · ${when(run.finished_at)}` : ""}</div>
                  {!!run.log && <pre ref={logRef} className="mono text-[12px] max-h-[280px] overflow-auto p-3 rounded-[10px] m-0" style={{ background: "var(--surface-2)" }} data-testid="run-log">{run.log}</pre>}
                </div>
              )}
              {s.last_health && (
                <div className="grid gap-1"><b className="text-[14px]">Health ({when(s.last_health_at)})</b>
                  <div className="flex flex-wrap gap-2">{s.last_health.map((c) => <span key={c.id} className={`chip ${c.status === "pass" ? "tone-ok" : c.status === "warn" ? "tone-warn" : "tone-danger"}`} title={c.message}>{c.title}</span>)}</div></div>
              )}
            </section>
            <section className="grid md:grid-cols-2 gap-4">
              <div className="glass p-4 grid gap-2 content-start">
                <h3 className="font-bold flex items-center gap-2"><History size={18} /> Plan versions</h3>
                {s.versions?.map((v) => (
                  <div key={v.version} className="flex items-center gap-2 text-[14px]">
                    <b>v{v.version}</b><span className="flex-1 muted">{v.note}</span>
                    {v.version === s.deployed_version ? <span className="chip tone-ok">Running</span>
                      : s.deployed_version && <button className="btn" disabled={busy} onClick={() => void start(`rollback/${v.version}`)}>Deploy this</button>}
                  </div>
                ))}
              </div>
              <div className="glass p-4 grid gap-2 content-start">
                <h3 className="font-bold">Recent runs</h3>
                {!s.runs?.length && <span className="muted text-[14px]">None yet.</span>}
                {s.runs?.map((r) => (
                  <button key={r.id} className="flex items-center gap-2 text-[14px] text-left cursor-pointer" onClick={() => void openRun(r)}>
                    {r.status === "running" ? <Loader2 size={14} className="animate-spin" /> : r.status === "succeeded" ? <CircleCheck size={14} className="tone-ok" /> : <CircleX size={14} className="tone-danger" />}
                    <span className="flex-1">{r.kind}{r.config_version ? ` v${r.config_version}` : ""}</span><span className="muted text-[12px]">{when(r.started_at)}</span>
                  </button>
                ))}
              </div>
            </section>
            <div className="flex"><span className="flex-1" /><button className="btn" onClick={() => void remove()}><Trash2 size={14} /> Stop managing this server</button></div>
          </div>
        )}
      </div>
    </>
  );
}
