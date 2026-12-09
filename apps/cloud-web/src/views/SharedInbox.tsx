"use client";

import { useState } from "react";
import { Bot, CheckCircle2, Clock, Eye, Lock, MessageSquare, Send, Tag, UserRound } from "lucide-react";
import { useStore } from "@/lib/store";

type St = "Open" | "Waiting on customer" | "Resolved";
interface Conv {
  id: string; from: string; subject: string; status: St; assignee: string; tags: string[]; sla: string; slaRisk: boolean; viewer?: string;
  thread: { who: string; me?: boolean; note?: boolean; ai?: boolean; at: string; text: string }[];
}

const TEAM = ["Unassigned", "Anita", "Joseph", "Kunal"];

const CONVS: Conv[] = [
  {
    id: "c1", from: "rohit.k@gmail.com", subject: "Points not credited for survey FR-2291", status: "Open", assignee: "Anita", tags: ["Points"], sla: "Reply due in 38 min", slaRisk: false, viewer: "Joseph",
    thread: [
      { who: "Rohit K", at: "16:42", text: "I completed survey FR-2291 on 7 Dec but my 120 points still aren't showing. Please check." },
      { who: "Anita", note: true, at: "16:55", text: "Checked Samptrek: completion recorded, in quality review. Should clear by 10 Dec." },
      { who: "Asha (AI draft)", ai: true, at: "16:56", text: "Hi Rohit, thanks for letting us know. Your survey was completed on 7 Dec and your 120 points are pending quality review, which takes up to 72 hours. They'll appear by 10 Dec. If not, reply here and we'll escalate." },
    ],
  },
  {
    id: "c2", from: "meena.p@rediffmail.com", subject: "Gift card code not working", status: "Open", assignee: "Unassigned", tags: ["Redemption", "Urgent"], sla: "Reply overdue by 12 min", slaRisk: true,
    thread: [{ who: "Meena P", at: "16:05", text: "The Amazon gift card code you sent says it is invalid. I redeemed 2,000 points for it." }],
  },
  {
    id: "c3", from: "s.fernandes@outlook.com", subject: "Delete my account", status: "Waiting on customer", assignee: "Joseph", tags: ["Privacy"], sla: "Waiting since 11:20",
    slaRisk: false,
    thread: [
      { who: "Sofia F", at: "10:58", text: "Please delete my account and all my data." },
      { who: "Joseph", me: true, at: "11:20", text: "Hi Sofia, please confirm the deletion using the secure link we've sent to this address. Once confirmed, your data is removed within 30 days." },
    ],
  },
  {
    id: "c4", from: "v.rao@yahoo.com", subject: "Thanks, points received", status: "Resolved", assignee: "Anita", tags: ["Points"], sla: "Resolved 14:02", slaRisk: false,
    thread: [{ who: "V Rao", at: "13:58", text: "Got my points, thank you!" }],
  },
];

export function SharedInbox() {
  const { notify } = useStore();
  const [convs, setConvs] = useState(CONVS);
  const [sel, setSel] = useState("c1");
  const [view, setView] = useState<"mine" | "open" | "all">("open");
  const [note, setNote] = useState("");
  const [internal, setInternal] = useState(true);
  const c = convs.find((x) => x.id === sel)!;
  const list = convs.filter((x) => view === "all" || (view === "open" ? x.status !== "Resolved" : x.assignee === "Kunal"));
  const patch = (p: Partial<Conv>) => setConvs(convs.map((x) => (x.id === c.id ? { ...x, ...p } : x)));

  const post = () => {
    if (!note.trim()) return;
    patch({ thread: [...c.thread, { who: "Kunal", me: !internal, note: internal, at: "now", text: note }] });
    setNote("");
    notify(internal ? "Internal note added. The customer can't see it." : "Prototype: reply not sent. Sending arrives in Phase 3.");
  };

  return (
    <div className="grid gap-3 lg:grid-cols-[minmax(0,340px)_1fr] min-h-[520px]">
      <section aria-label="Shared conversations" className="glass overflow-hidden flex flex-col">
        <div className="p-3 border-b border-[var(--border)]">
          <div className="text-[13px] muted">Shared mailbox</div><b className="text-[15px] break-all">support@myfrequentrewards.com</b>
          <div className="tabs mt-2" role="radiogroup" aria-label="View">{([["open", "Open"], ["mine", "Mine"], ["all", "All"]] as const).map(([k, l]) => <button key={k} role="radio" aria-checked={view === k} aria-selected={view === k} className="tab" onClick={() => setView(k)}>{l}</button>)}</div>
        </div>
        <ul className="list-none m-0 p-1.5 overflow-y-auto">
          {list.map((x) => (
            <li key={x.id}><button onClick={() => setSel(x.id)} aria-current={sel === x.id ? "true" : undefined} className="w-full text-left p-3 rounded-[14px] border-0 cursor-pointer grid gap-0.5" style={{ background: sel === x.id ? "var(--surface-2)" : "transparent" }}>
              <span className="flex items-center gap-2"><span className="flex-1 truncate font-semibold text-[14px]">{x.from}</span><span className="text-[12px] muted">{x.assignee === "Unassigned" ? "—" : x.assignee}</span></span>
              <span className="truncate text-[14px]">{x.subject}</span>
              <span className={`text-[12px] flex items-center gap-1 ${x.slaRisk ? "tone-danger" : "muted"}`}><Clock size={12} />{x.sla}</span>
            </button></li>
          ))}
          {list.length === 0 && <li className="p-4 muted text-[14px]">Nothing assigned to you. Nice.</li>}
        </ul>
      </section>

      <article aria-label="Conversation" className="glass p-5 grid gap-3 content-start overflow-y-auto">
        {c.viewer && (
          <div className="flex items-center gap-2 text-[13px] p-2 rounded-[10px] tone-info" style={{ background: "var(--surface)" }}><Eye size={14} /> {c.viewer} is also viewing this conversation. You won't both reply by accident: whoever sends first locks the reply.</div>
        )}
        <div className="flex items-start gap-3 flex-wrap">
          <div className="flex-1 min-w-[200px]"><h2 className="text-[20px] font-bold">{c.subject}</h2><div className="text-[13px] muted">{c.from}</div></div>
          <span className={`chip ${c.status === "Resolved" ? "tone-ok" : c.status === "Open" ? "tone-info" : ""}`}>{c.status}</span>
        </div>
        <div className="flex gap-2 flex-wrap items-center">
          <label className="flex items-center gap-1.5 text-[13px]"><UserRound size={14} /> <span className="sr-only">Assigned to</span>
            <select className="input h-9 py-0 text-[13px]" aria-label="Assigned to" value={c.assignee} onChange={(e) => { patch({ assignee: e.target.value }); notify(`Assigned to ${e.target.value} (preview only).`); }}>{TEAM.map((t) => <option key={t}>{t}</option>)}</select>
          </label>
          <select className="input h-9 py-0 text-[13px] w-auto" aria-label="Status" value={c.status} onChange={(e) => patch({ status: e.target.value as St })}>{(["Open", "Waiting on customer", "Resolved"] as St[]).map((s) => <option key={s}>{s}</option>)}</select>
          {c.tags.map((t) => <span key={t} className={`chip ${t === "Urgent" ? "tone-danger" : ""}`}><Tag size={12} />{t}</span>)}
        </div>

        <ol className="list-none p-0 m-0 grid gap-2">
          {c.thread.map((m, i) => (
            <li key={i} className="p-3 rounded-[14px] text-[14px]" style={{ background: m.note ? "color-mix(in srgb, var(--warn) 12%, transparent)" : m.ai ? "color-mix(in srgb, var(--accent-3) 12%, transparent)" : m.me ? "var(--surface-2)" : "var(--surface)", border: m.ai ? "1px dashed var(--accent-3)" : "1px solid transparent" }}>
              <div className="flex items-center gap-2 text-[12px] mb-1">
                {m.note ? <Lock size={12} /> : m.ai ? <Bot size={12} /> : <MessageSquare size={12} />}
                <b>{m.who}</b><span className="faint">{m.at}</span>
                {m.note && <span className="tone-warn">Internal note · customer can't see this</span>}
                {m.ai && <span className="muted">Draft · not sent</span>}
              </div>
              {m.text}
              {m.ai && (
                <div className="flex gap-2 mt-2">
                  <button className="btn btn-sm btn-primary" onClick={() => notify("Prototype: approved, but nothing was sent.")}><CheckCircle2 size={14} /> Approve and send</button>
                  <button className="btn btn-sm" onClick={() => setNote(m.text)}>Edit first</button>
                </div>
              )}
            </li>
          ))}
        </ol>

        <div className="grid gap-2 p-3 rounded-[14px]" style={{ background: "var(--surface)" }}>
          <div className="tabs justify-self-start" role="radiogroup" aria-label="Reply type">
            <button role="radio" aria-checked={!internal} aria-selected={!internal} className="tab" onClick={() => setInternal(false)}>Reply to customer</button>
            <button role="radio" aria-checked={internal} aria-selected={internal} className="tab" onClick={() => setInternal(true)}>Internal note</button>
          </div>
          <textarea className="input min-h-[80px]" aria-label={internal ? "Internal note" : "Reply"} placeholder={internal ? "Only your team sees this. Type @ to mention someone." : `Reply to ${c.from}`} value={note} onChange={(e) => setNote(e.target.value)} />
          <button className="btn btn-primary justify-self-start" onClick={post}><Send size={15} /> {internal ? "Add note" : "Send reply"}</button>
        </div>
      </article>
    </div>
  );
}
