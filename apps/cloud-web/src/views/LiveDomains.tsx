"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Copy, Plus, RefreshCw } from "lucide-react";
import { useStore } from "@/lib/store";
import { useSession } from "@/lib/session";
import { api, ApiError, type CheckStatus, type Domain } from "@/lib/api";
import { InfoButton } from "@/components/InfoButton";
import { GUIDE, PLAIN, Ring } from "./Domains";

const LABEL: Record<string, string> = { ownership: "Ownership", spf: "SPF", dkim: "DKIM", dmarc: "DMARC", mx: "MX (incoming mail)" };
const STATUS: Record<CheckStatus, { label: string; tone: string }> = {
  pass: { label: "Working", tone: "tone-ok" },
  warn: { label: "Needs attention", tone: "tone-warn" },
  fail: { label: "Problem", tone: "tone-danger" },
};
const health = (d: Domain) => (d.lastCheck ? Math.round((d.lastCheck.reduce((s, c) => s + (c.status === "pass" ? 1 : c.status === "warn" ? 0.5 : 0), 0) / d.lastCheck.length) * 100) : 0);

export function LiveDomains() {
  const { notify } = useStore();
  const { orgId } = useSession();
  const [domains, setDomains] = useState<Domain[] | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [sel, setSel] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [addErr, setAddErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<"add" | "check" | null>(null);

  const load = useCallback(async () => {
    try {
      const list = await api<Domain[]>("GET", `/orgs/${orgId}/domains`);
      setDomains(list);
      setSel((s) => (s && list.some((d) => d.id === s) ? s : list[0]?.id ?? null));
      setLoadErr(null);
    } catch (e) { setLoadErr((e as ApiError).message); }
  }, [orgId]);
  useEffect(() => { void load(); }, [load]);

  const replace = (d: Domain) => setDomains((list) => (list ?? []).map((x) => (x.id === d.id ? d : x)));

  const add = async (e: FormEvent) => {
    e.preventDefault();
    setBusy("add"); setAddErr(null);
    try {
      const d = await api<Domain>("POST", `/orgs/${orgId}/domains`, { name });
      setDomains((list) => [...(list ?? []), d].sort((a, b) => a.name.localeCompare(b.name)));
      setSel(d.id); setName("");
      notify(`${d.name} added. Publish the records below, then check.`);
    } catch (x) { const err = x as ApiError; setAddErr(err.field("name") ?? err.message); } finally { setBusy(null); }
  };

  const check = async (d: Domain) => {
    setBusy("check");
    try { replace(await api<Domain>("POST", `/orgs/${orgId}/domains/${d.id}/check`)); notify("DNS checked just now."); }
    catch (x) { notify((x as ApiError).message); } finally { setBusy(null); }
  };

  const copy = async (t: string) => { try { await navigator.clipboard.writeText(t); notify("Copied"); } catch { notify("Copy isn't available here. Select the text instead."); } };
  const d = domains?.find((x) => x.id === sel) ?? null;

  return (
    <div className="max-w-[1240px] mx-auto">
      <div className="flex items-center gap-3 flex-wrap"><h1 className="text-[32px] font-extrabold">Domains</h1><InfoButton id="domain" /><span className="chip tone-ok"><span className="dot" /> Live</span></div>
      <p className="muted mt-1">Your organisation's domains, checked against real DNS. SampMail never changes your DNS for you.</p>

      <form onSubmit={add} className="glass p-3 mt-5 flex gap-2 flex-wrap items-start" style={{ borderRadius: 18 }} noValidate>
        <div className="flex-1 min-w-[200px] grid gap-1">
          <label htmlFor="new-domain" className="sr-only">Domain to add</label>
          <input id="new-domain" className="input" placeholder="yourcompany.com" value={name} onChange={(e) => setName(e.target.value)} aria-invalid={!!addErr} aria-describedby={addErr ? "add-err" : undefined} />
          {addErr && <span id="add-err" className="text-[13px] tone-danger px-1">{addErr}</span>}
        </div>
        <button className="btn btn-primary" type="submit" disabled={busy === "add" || !name.trim()}><Plus size={16} /> {busy === "add" ? "Adding…" : "Add domain"}</button>
      </form>

      {loadErr && <div role="alert" className="glass p-4 mt-4 tone-danger">{loadErr}</div>}
      {domains === null && !loadErr && <div className="glass p-6 mt-4 muted" role="status">Loading domains…</div>}
      {domains?.length === 0 && <div className="glass p-8 mt-4 text-center"><b>No domains yet</b><p className="muted text-[14px] mt-1">Add the domain your email addresses will use, like yourcompany.com.</p></div>}

      {domains && domains.length > 0 && (
        <div className="grid lg:grid-cols-[320px_1fr] gap-4 mt-4">
          <div className="grid gap-3 content-start">
            {domains.map((x) => (
              <button key={x.id} onClick={() => setSel(x.id)} className="glass lum-border p-4 flex items-center gap-3 text-left cursor-pointer" style={{ borderColor: sel === x.id ? "var(--accent-2)" : undefined }} aria-pressed={sel === x.id}>
                <Ring value={health(x)} />
                <span className="flex-1"><b className="block break-all">{x.name}</b>
                  <span className="text-[13px] muted">{x.lastCheck ? `${x.lastCheck.filter((c) => c.status === "pass").length} of ${x.lastCheck.length} checks working` : "Not checked yet"}</span>
                  <span className={`chip mt-1 ${x.verified ? "tone-ok" : "tone-info"}`}>{x.verified ? "Ownership proved" : "Ownership not proved"}</span></span>
              </button>
            ))}
          </div>

          {d && (
            <section className="glass p-4 sm:p-5 grid gap-4 content-start">
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-[20px] font-bold flex-1 break-all">{d.name}</h2>
                <button className="btn btn-sm" onClick={() => check(d)} disabled={busy === "check"}><RefreshCw size={14} className={busy === "check" ? "animate-spin" : ""} /> {busy === "check" ? "Checking DNS…" : "Check DNS now"}</button>
              </div>
              <div className="text-[13px] muted">{d.lastCheckedAt ? `Last checked ${new Date(d.lastCheckedAt).toLocaleString()}` : "Publish the records below at your DNS provider, then press Check DNS now. Changes can take up to an hour to appear."}</div>

              <ul className="list-none p-0 m-0 grid gap-2" aria-label="DNS checks">
                {(["ownership", "spf", "dkim", "dmarc", "mx"] as const).map((id) => {
                  const c = d.lastCheck?.find((x) => x.id === id);
                  const s = c ? STATUS[c.status] : { label: "Not checked", tone: "" };
                  const recs = d.records.filter((r) => r.purpose === id);
                  return (
                    <li key={id} className="rounded-[16px] border border-[var(--border)] p-3 grid gap-2" style={{ background: "var(--surface)" }}>
                      <div className="flex items-center gap-3">
                        <span className="flex-1"><b>{LABEL[id]}</b><span className="block text-[13px] muted">{PLAIN[id]}</span></span>
                        <span className={`chip ${s.tone}`}>{s.label}</span>
                        {GUIDE[id] && <InfoButton id={GUIDE[id]!} />}
                      </div>
                      {c && <div className="text-[14px]">{c.message}{c.fix && <div className="text-[13px] mt-1" style={{ color: "var(--warn)" }}>{c.fix}</div>}</div>}
                      {c && c.found.length > 0 && <div className="text-[12px] faint mono break-all">Found: {c.found.join(" | ")}</div>}
                      <div className="scroll-x">
                        <table className="w-full text-[13px] border-collapse">
                          <thead><tr className="text-left muted"><th className="pr-3 py-1">Type</th><th className="pr-3 py-1">Host</th><th className="py-1">Value</th><th /></tr></thead>
                          <tbody>{recs.map((r) => (
                            <tr key={r.host + r.value}><td className="pr-3 py-1 mono">{r.type}{r.priority ? ` ${r.priority}` : ""}</td><td className="pr-3 py-1 mono break-all">{r.host}</td><td className="py-1 mono break-all">{r.value}</td>
                              <td className="pl-2"><button className="icon-btn" aria-label={`Copy ${LABEL[id]} value`} onClick={() => copy(r.value)}><Copy size={14} /></button></td></tr>
                          ))}</tbody>
                        </table>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </section>
          )}
        </div>
      )}
    </div>
  );
}
