"use client";

import { useEffect, useState } from "react";
import { Archive, Clock, FileText, Forward, Inbox as InboxIcon, PenLine, Reply, ReplyAll, Send, Sparkles, Star, Trash2, X, ShieldAlert, ChevronLeft, Users } from "lucide-react";
import { useStore } from "@/lib/store";
import { demoMail } from "@/lib/demo-data";
import { SimBadge } from "@/components/InfoButton";
import { SharedInbox } from "./SharedInbox";
import { LIVE } from "@/lib/api";
import { LiveWebmail } from "./LiveWebmail";
import { LiveSharedInbox } from "./LiveSharedInbox";

const FOLDERS = [
  { id: "inbox", label: "Inbox", icon: InboxIcon, count: 12 },
  { id: "priority", label: "Priority", icon: Star, count: 2 },
  { id: "drafts", label: "Drafts", icon: FileText, count: 1 },
  { id: "sent", label: "Sent", icon: Send },
  { id: "snoozed", label: "Snoozed", icon: Clock },
  { id: "archive", label: "Archive", icon: Archive },
  { id: "spam", label: "Spam", icon: ShieldAlert },
  { id: "trash", label: "Trash", icon: Trash2 },
];

export function Inbox() {
  return LIVE ? <LiveInbox /> : <DemoInbox />;
}

/** Live: the person's own mailbox (webmail) and the team's shared inboxes, side by side. */
function LiveInbox() {
  const [tab, setTab] = useState<"mine" | "shared">("mine");
  useEffect(() => { try { if (sessionStorage.getItem("sampmail.inbox-tab") === "shared") setTab("shared"); } catch { /* storage blocked */ } }, []);
  const pick = (t: "mine" | "shared") => { setTab(t); try { sessionStorage.setItem("sampmail.inbox-tab", t); } catch { /* storage blocked */ } };
  return (
    <div className="max-w-[1400px] mx-auto h-full flex flex-col gap-3">
      <div className="tabs self-start" role="tablist" aria-label="Mail">
        <button role="tab" aria-selected={tab === "mine"} className="tab flex items-center gap-1.5" onClick={() => pick("mine")}><InboxIcon size={14} /> My mailbox</button>
        <button role="tab" aria-selected={tab === "shared"} className="tab flex items-center gap-1.5" onClick={() => pick("shared")}><Users size={14} /> Shared inboxes</button>
      </div>
      {tab === "mine" ? <LiveWebmail /> : <LiveSharedInbox />}
    </div>
  );
}

function DemoInbox() {
  const { notify } = useStore();
  const [folder, setFolder] = useState("inbox");
  const [openId, setOpenId] = useState<string | null>(demoMail[0].id);
  const [compose, setCompose] = useState<null | { to: string; subject: string; body: string }>(null);
  const [mobileReading, setMobileReading] = useState(false);
  const list = folder === "priority" ? demoMail.filter((m) => m.priority) : folder === "inbox" ? demoMail : [];
  const msg = demoMail.find((m) => m.id === openId);

  const send = () => {
    if (!compose) return;
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(compose.to.split(",")[0].trim())) { notify("Add at least one valid recipient address."); return; }
    setCompose(null);
    notify("Prototype: message not sent. Sending arrives with real mail servers in Phase 3.");
  };

  return (
    <div className="max-w-[1400px] mx-auto h-full flex flex-col">
      <div className="flex items-center gap-3 flex-wrap mb-3">
        <h1 className="text-[28px] font-extrabold">My Email</h1><SimBadge />
        <span className="flex-1" />
        <button className="btn btn-primary" onClick={() => setCompose({ to: "", subject: "", body: "" })}><PenLine size={16} /> Write an email</button>
      </div>

      <div className="grid gap-3 md:grid-cols-[200px_minmax(0,340px)_1fr] flex-1 min-h-[520px]">
        <nav aria-label="Folders" className="glass p-2 hidden md:block">
          {FOLDERS.map((f) => (
            <button key={f.id} onClick={() => setFolder(f.id)} aria-current={folder === f.id ? "page" : undefined}
              className="w-full flex items-center gap-2.5 px-3 h-10 rounded-[12px] border-0 cursor-pointer text-[14px]"
              style={{ background: folder === f.id ? "var(--surface-2)" : "transparent", fontWeight: folder === f.id ? 650 : 500 }}>
              <f.icon size={16} /> <span className="flex-1 text-left">{f.label}</span>{f.count && <span className="text-[12px] muted">{f.count}</span>}
            </button>
          ))}
          <div className="text-[12px] faint px-3 mt-3 mb-1">Shared mailboxes</div>
          <button onClick={() => setFolder("shared")} aria-current={folder === "shared" ? "page" : undefined}
            className="w-full flex items-center gap-2.5 px-3 h-10 rounded-[12px] border-0 cursor-pointer text-[14px]"
            style={{ background: folder === "shared" ? "var(--surface-2)" : "transparent", fontWeight: folder === "shared" ? 650 : 500 }}>
            <Users size={16} /> <span className="flex-1 text-left truncate">MFR Support</span><span className="text-[12px] muted">3</span>
          </button>
        </nav>

        {folder === "shared" ? (
          <div className="grid gap-3 md:col-span-2">
            <button className="btn btn-sm btn-ghost md:hidden justify-self-start" onClick={() => setFolder("inbox")}><ChevronLeft size={14} /> My inbox</button>
            <SharedInbox />
          </div>
        ) : <>

        <section aria-label="Messages" className={`glass overflow-hidden flex flex-col ${mobileReading ? "hidden md:flex" : ""}`}>
          <div className="md:hidden p-2"><select className="input" value={folder} onChange={(e) => setFolder(e.target.value)} aria-label="Folder">{FOLDERS.map((f) => <option key={f.id} value={f.id}>{f.label}</option>)}<option value="shared">Shared: MFR Support</option></select></div>
          {list.length === 0 ? (
            <div className="flex-1 grid place-items-center p-8 text-center">
              <div><InboxIcon size={36} className="mx-auto faint" /><div className="font-bold mt-3">Nothing here</div><div className="text-[14px] muted">Messages you move to {FOLDERS.find((f) => f.id === folder)?.label} will appear here.</div></div>
            </div>
          ) : (
            <ul className="list-none m-0 p-1.5 overflow-y-auto">
              {list.map((m) => (
                <li key={m.id}>
                  <button onClick={() => { setOpenId(m.id); setMobileReading(true); }} className="w-full text-left p-3 rounded-[14px] border-0 cursor-pointer grid gap-0.5"
                    style={{ background: openId === m.id ? "var(--surface-2)" : "transparent" }} aria-current={openId === m.id ? "true" : undefined}>
                    <span className="flex items-center gap-2">
                      {m.unread && <span className="dot tone-info" aria-label="Unread" />}
                      <span className={`flex-1 truncate ${m.unread ? "font-bold" : ""}`}>{m.from}</span>
                      <span className="text-[12px] faint">{m.time}</span>
                    </span>
                    <span className={`truncate text-[14px] ${m.unread ? "font-semibold" : ""}`}>{m.subject}</span>
                    <span className="truncate text-[13px] muted">{m.preview}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        <article aria-label="Reading pane" className={`glass p-5 overflow-y-auto ${mobileReading ? "" : "hidden md:block"}`}>
          {msg ? (
            <>
              <button className="btn btn-sm btn-ghost md:hidden mb-2" onClick={() => setMobileReading(false)}><ChevronLeft size={14} /> Back</button>
              <div className="flex gap-1 flex-wrap mb-4" role="toolbar" aria-label="Message actions">
                {[[Reply, "Reply"], [ReplyAll, "Reply all"], [Forward, "Forward"], [Archive, "Archive"], [Clock, "Snooze"], [Trash2, "Delete"]].map(([Icon, label]) => {
                  const I = Icon as typeof Reply;
                  return <button key={label as string} className="btn btn-sm btn-ghost" onClick={() => label === "Reply" || label === "Reply all" || label === "Forward" ? setCompose({ to: label === "Forward" ? "" : msg.addr, subject: `${label === "Forward" ? "Fwd" : "Re"}: ${msg.subject}`, body: "" }) : notify(`Prototype: ${label} is simulated.`)}><I size={15} /> <span className="hidden xl:inline">{label as string}</span></button>;
                })}
              </div>
              <h2 className="text-[22px] font-bold">{msg.subject}</h2>
              <div className="flex items-center gap-3 mt-3">
                <div className="dim-icon" style={{ width: 40, height: 40, borderRadius: 999 }}>{msg.from[0]}</div>
                <div className="flex-1"><b>{msg.from}</b><div className="text-[13px] muted">{msg.addr}</div></div>
                <span className="chip">{msg.label}</span>
              </div>
              <div className="mt-4 p-3 rounded-[14px] text-[14px]" style={{ background: "color-mix(in srgb, var(--accent-3) 12%, transparent)" }}>
                <div className="flex items-center gap-2 font-semibold"><Sparkles size={15} /> Summary</div>
                <p className="m-0 mt-1 muted">A preview of SampAI thread summaries. In this prototype the summary is written by hand; the private, self-hosted AI arrives in Phase 9.</p>
              </div>
              <div className="mt-5 leading-relaxed">
                <p>Hi team,</p>
                <p>{msg.preview.replace("…", ".")} I&apos;ll share a fuller update by end of day.</p>
                <p>Regards,<br />{msg.from}</p>
              </div>
            </>
          ) : <div className="muted">Select a message to read it.</div>}
        </article>
        </>}
      </div>

      {compose && (
        <>
          <div className="scrim fade-in" onClick={() => setCompose(null)} />
          <div role="dialog" aria-modal="true" aria-label="Write an email" className="glass glass-panel fade-in fixed z-[70] bottom-3 right-3 w-[min(620px,calc(100vw-24px))] p-4 grid gap-3">
            <div className="flex items-center"><h2 className="text-[18px] font-bold flex-1">New message</h2><button className="icon-btn" aria-label="Close" onClick={() => setCompose(null)}><X size={18} /></button></div>
            <input className="input" aria-label="To" placeholder="To" value={compose.to} onChange={(e) => setCompose({ ...compose, to: e.target.value })} />
            <input className="input" aria-label="Subject" placeholder="Subject" value={compose.subject} onChange={(e) => setCompose({ ...compose, subject: e.target.value })} />
            <textarea className="input min-h-[180px]" aria-label="Message" placeholder="Write your message…" value={compose.body} onChange={(e) => setCompose({ ...compose, body: e.target.value })} />
            <div className="flex gap-2 flex-wrap items-center">
              <button className="btn btn-primary" onClick={send}><Send size={15} /> Send</button>
              <button className="btn" onClick={() => notify("Prototype: scheduled sending is simulated.")}><Clock size={15} /> Schedule</button>
              <button className="btn btn-ghost" onClick={() => notify("Prototype: AI writing help arrives with private AI in Phase 9.")}><Sparkles size={15} /> Help me write</button>
              <span className="flex-1" />
              <span className="text-[12px] faint">Undo send: 10 seconds</span>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
