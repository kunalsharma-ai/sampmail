"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { AlertTriangle, Bot, Info, Send, ShieldAlert } from "lucide-react";
import { useSession } from "@/lib/session";
import { api, ApiError, can } from "@/lib/api";

interface Fact { id: string; area: string; text: string }
interface Check { level: "high" | "medium" | "info"; title: string; detail: string; where: string; facts: string[] }
interface Turn { role: "user" | "assistant"; content: string; cited?: Fact[]; model?: string }

const LEVEL: Record<Check["level"], { c: string; I: typeof AlertTriangle; label: string }> = {
  high: { c: "#FF7185", I: ShieldAlert, label: "Act now" },
  medium: { c: "#E7C58B", I: AlertTriangle, label: "Worth a look" },
  info: { c: "#5AC8FA", I: Info, label: "Suggestion" },
};
const STARTERS = ["What needs my attention today?", "Who is being targeted the most, and how?", "Are we protected if a mailbox password is stolen?", "Explain the latest held message in simple words."];

/** Security copilot (live mode): plain checks from the organisation's own data, and questions answered by SampMail's own model server. */
export function LiveCopilot() {
  const { orgId, org } = useSession();
  const [facts, setFacts] = useState<Fact[] | null>(null);
  const [checks, setChecks] = useState<Check[]>([]);
  const [err, setErr] = useState<ApiError | null>(null);
  const [q, setQ] = useState("");
  const [turns, setTurns] = useState<Turn[]>([]);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => api<{ facts: Fact[]; checks: Check[] }>("GET", `/orgs/${orgId}/security/copilot`).then((r) => { setFacts(r.facts); setChecks(r.checks); }).catch(setErr), [orgId]);
  useEffect(() => { void load(); }, [load]);
  if (!can(org, "threats.manage")) return <section className="glass p-5 mt-4"><p className="m-0 muted">The security copilot is for owners, admins and security administrators.</p></section>;
  const ask = async (question: string, e?: FormEvent) => {
    e?.preventDefault(); if (!question.trim() || busy) return;
    setBusy(true); setErr(null);
    const history = turns.slice(-6).map(({ role, content }) => ({ role, content }));
    setTurns((t) => [...t, { role: "user", content: question }]); setQ("");
    try {
      const r = await api<{ answer: string; model: string; cited: Fact[] }>("POST", `/orgs/${orgId}/security/copilot/ask`, { question, history });
      setTurns((t) => [...t, { role: "assistant", content: r.answer, cited: r.cited, model: r.model }]);
    } catch (x) { setErr(x as ApiError); setTurns((t) => t.slice(0, -1)); setQ(question); } finally { setBusy(false); }
  };
  const byId = (id: string) => facts?.find((f) => f.id === id);
  return (
    <div className="grid lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)] gap-4 mt-4">
      <section className="glass p-5 grid gap-3 content-start" aria-label="Checks">
        <h2 className="text-[18px] font-bold m-0">What to look at</h2>
        <p className="m-0 muted text-[13px]">Worked out from your organisation&rsquo;s own security data, without AI.</p>
        {!facts && !err && <span className="muted" role="status">Loading…</span>}
        {facts && !checks.length && <p className="m-0 text-[14px]">Nothing needs attention right now.</p>}
        <ul className="list-none m-0 p-0 grid gap-2">{checks.map((c, i) => { const L = LEVEL[c.level]; return (
          <li key={i} className="p-3 rounded-[12px] grid gap-1" style={{ background: "var(--surface)", borderLeft: `4px solid ${L.c}` }}>
            <span className="flex items-center gap-2 font-bold"><L.I size={15} style={{ color: L.c }} aria-hidden="true" /> {c.title}<span className="chip text-[11px] ml-auto" style={{ color: L.c }}>{L.label}</span></span>
            <span className="text-[14px]">{c.detail}</span>
            <span className="text-[12px] muted">{c.where}</span>
            <details className="text-[12px] muted"><summary className="cursor-pointer">Based on</summary><ul className="m-0 pl-5">{c.facts.map((f) => <li key={f}>{byId(f)?.text}</li>)}</ul></details>
          </li>); })}</ul>
        {facts && <details className="text-[13px]"><summary className="cursor-pointer font-semibold">Everything the copilot can see ({facts.length} facts)</summary>
          <ul className="m-0 pl-5 grid gap-1 mt-2">{facts.map((f) => <li key={f.id}><span className="faint">{f.id}</span> {f.text}</li>)}</ul></details>}
      </section>
      <section className="glass p-5 grid gap-3 content-start" aria-label="Ask the copilot">
        <h2 className="text-[18px] font-bold m-0 flex items-center gap-2"><Bot size={18} /> Ask the security copilot</h2>
        <p className="m-0 muted text-[13px]">Answers come from SampMail&rsquo;s own AI server, use only the facts on the left, and show which ones. Check before acting.</p>
        {!turns.length && <div className="flex gap-2 flex-wrap">{STARTERS.map((s) => <button key={s} className="btn btn-sm" disabled={busy} onClick={() => void ask(s)}>{s}</button>)}</div>}
        <ol className="list-none m-0 p-0 grid gap-2" aria-label="Conversation" aria-live="polite">{turns.map((t, i) => (
          <li key={i} className="p-3 rounded-[12px] text-[14px] whitespace-pre-wrap" style={{ background: t.role === "user" ? "rgba(61,90,254,0.18)" : "var(--surface)", justifySelf: t.role === "user" ? "end" : "stretch", maxWidth: t.role === "user" ? "85%" : undefined }}>
            {t.content}
            {t.cited && t.cited.length > 0 && <details className="mt-2 text-[12px] muted"><summary className="cursor-pointer">Sources ({t.cited.length})</summary><ul className="m-0 pl-5">{t.cited.map((f) => <li key={f.id}><b>{f.id}</b> {f.text}</li>)}</ul></details>}
            {t.role === "assistant" && t.cited && !t.cited.length && <span className="block mt-2 text-[12px] tone-warn">This answer cites none of your data. Treat it with care.</span>}
            {t.model && <span className="block mt-1 text-[11px] faint">{t.model}</span>}
          </li>))}
          {busy && <li className="muted text-[14px]" role="status">Thinking…</li>}
        </ol>
        {err && <div role="alert" className="text-[14px] tone-danger">{err.message}</div>}
        <form className="flex gap-2" onSubmit={(e) => void ask(q, e)}>
          <label htmlFor="cp-q" className="sr-only">Your question</label>
          <input id="cp-q" className="input flex-1" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Ask about threats, held mail, backups, keys…" maxLength={1000} />
          <button className="btn btn-primary" type="submit" disabled={busy || q.trim().length < 3}><Send size={14} /> Ask</button>
        </form>
      </section>
    </div>
  );
}
