"use client";

import { useEffect, useState, type FormEvent } from "react";
import { Download, FileText, Lock, Mail, Reply, Send, ShieldCheck } from "lucide-react";
import { API_URL, ApiError } from "@/lib/api";

/** The page a recipient of a confidential message opens from the link in their email. Needs no SampMail account. */

export function readSecureLink(): string | null {
  if (typeof window === "undefined") return null;
  const m = window.location.hash.match(/^#secure=(smc_[A-Za-z0-9_-]+)$/);
  return m ? m[1] : null;
}

interface Start { sender: string; senderName: string; to: string; verify: "email_code" | "passcode" | "link"; expiresAt: string; state: string; message?: string; codeSent?: boolean }
interface Msg { sender: string; senderName: string; to: string; subject: string; text: string; expiresAt: string; sessionUntil: string; allowReply: boolean; allowDownload: boolean; replies: { at: string; text: string }[]; attachments: { index: number; filename: string; contentType: string; size: number }[] }

async function portal<T>(method: "GET" | "POST", path: string, body?: unknown, session?: string, raw = false): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${API_URL}/v1/portal${path}`, { method, headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(session ? { "x-portal-session": session } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch { throw new ApiError(0, "network", "Can't reach SampMail. Check your connection and try again."); }
  if (raw && res.ok) return (await res.blob()) as T;
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, data?.error ?? "error", typeof data?.message === "string" ? data.message : "Something went wrong. Try again.", data?.fields ?? []);
  return data as T;
}
const when = (s: string) => new Date(s).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
const size = (n: number) => n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;

function Frame({ children, wide }: { children: React.ReactNode; wide?: boolean }) {
  return (
    <div className="min-h-dvh grid place-items-center p-4">
      <div className="sm-aurora" aria-hidden="true"><i /></div>
      <main className={`glass glass-panel w-full ${wide ? "max-w-[820px]" : "max-w-[460px]"} p-6 sm:p-8 grid gap-4 fade-in`}>
        <div className="flex items-center gap-3">
          <div className="dim-icon" style={{ width: 40, height: 40, ["--c1" as string]: "#315CF5", ["--c2" as string]: "#00CFE8" }}><Mail size={20} /></div>
          <b className="display text-[22px] flex-1">SampMail</b>
          <span className="chip"><Lock size={12} /> Confidential</span>
        </div>
        {children}
      </main>
    </div>
  );
}

export function SecurePortal({ token }: { token: string }) {
  const [start, setStart] = useState<Start | null>(null);
  const [err, setErr] = useState<ApiError | null>(null);
  const [code, setCode] = useState("");
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [session, setSession] = useState<string | null>(null);
  const [msg, setMsg] = useState<Msg | null>(null);
  const [reply, setReply] = useState("");
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => { portal<Start>("POST", "/start", { token }).then((s) => { setStart(s); if (s.codeSent) setSentTo(s.to); }).catch(setErr); }, [token]);
  const load = async (s: string) => { setMsg(await portal<Msg>("GET", "/message", undefined, s)); };
  const act = async (fn: () => Promise<void>) => { setBusy(true); setErr(null); try { await fn(); } catch (e) { setErr(e as ApiError); if ((e as ApiError).code === "session_expired") { setSession(null); setMsg(null); } } finally { setBusy(false); } };
  const ask = () => act(async () => { const r = await portal<{ sentTo: string }>("POST", "/code", { token }); setSentTo(r.sentTo); });
  const verify = (e?: FormEvent) => { e?.preventDefault(); void act(async () => { const r = await portal<{ session: string }>("POST", "/verify", { token, code: code || undefined }); setSession(r.session); setCode(""); await load(r.session); }); };
  const download = (a: Msg["attachments"][number]) => act(async () => {
    const blob = await portal<Blob>("GET", `/attachments/${a.index}`, undefined, session!, true);
    const u = URL.createObjectURL(blob); const l = document.createElement("a"); l.href = u; l.download = a.filename; l.click(); setTimeout(() => URL.revokeObjectURL(u), 10_000);
  });
  const send = (e: FormEvent) => { e.preventDefault(); void act(async () => { const r = await portal<{ delivered: boolean }>("POST", "/reply", { text: reply }, session!); setReply(""); setNote(r.delivered ? "Reply sent. It's in their inbox." : "Reply saved. They'll see it with the message."); await load(session!); }); };
  const Problem = () => err ? <div role="alert" className="text-[14px] tone-danger">{err.fields.length ? err.fields.map((f) => f.problem).join(" ") : err.message}</div> : null;

  if (!start) return <Frame>{err ? <Problem /> : <span className="muted" role="status">Opening…</span>}</Frame>;
  const who = start.senderName || start.sender;
  if (start.state !== "ready") return <Frame><h1 className="text-[24px] font-extrabold m-0">This message can&rsquo;t be opened</h1><p className="m-0 muted">{start.message}</p></Frame>;

  if (!msg) return (
    <Frame>
      <div><h1 className="text-[24px] font-extrabold m-0">{who} sent you a confidential message</h1>
        <p className="muted text-[14px] mt-1 mb-0">From {start.sender} to {start.to}. It can be opened until {when(start.expiresAt)}.</p></div>
      {start.verify === "link" ? (
        <button className="btn btn-primary justify-center" disabled={busy} onClick={() => verify()}><ShieldCheck size={16} /> Open the message</button>
      ) : start.verify === "email_code" && !sentTo ? (
        <>
          <p className="m-0 text-[14px]">To check it&rsquo;s you, we&rsquo;ll email a one-time code to {start.to}.</p>
          <button className="btn btn-primary justify-center" disabled={busy} onClick={() => void ask()}><Mail size={16} /> {busy ? "Sending…" : "Email me a code"}</button>
        </>
      ) : (
        <form className="grid gap-3" onSubmit={verify} noValidate>
          <div className="field">
            <label htmlFor="portal-code">{start.verify === "passcode" ? `Passcode from ${who}` : `Code sent to ${sentTo}`}</label>
            <input id="portal-code" className="input" value={code} onChange={(e) => setCode(e.target.value)} autoFocus autoComplete={start.verify === "passcode" ? "off" : "one-time-code"} inputMode={start.verify === "passcode" ? "text" : "numeric"} type={start.verify === "passcode" ? "password" : "text"} />
          </div>
          <button className="btn btn-primary justify-center" type="submit" disabled={busy || !code}><ShieldCheck size={16} /> {busy ? "Checking…" : "Open the message"}</button>
          {start.verify === "email_code" && <button type="button" className="btn btn-sm justify-self-start" disabled={busy} onClick={() => void ask()}>Send another code</button>}
        </form>
      )}
      <Problem />
      <p className="m-0 text-[12px] faint">The message is kept encrypted on SampMail, not in your email. {who} can see when it&rsquo;s opened.</p>
    </Frame>
  );

  return (
    <Frame wide>
      <div className="grid gap-1">
        <h1 className="text-[24px] font-extrabold m-0">{msg.subject || "(no subject)"}</h1>
        <span className="text-[14px] muted">From {msg.senderName ? `${msg.senderName} <${msg.sender}>` : msg.sender} · to {msg.to}</span>
        <span className="text-[12px] faint">Available until {when(msg.expiresAt)}. This page closes itself at {new Date(msg.sessionUntil).toLocaleTimeString([], { timeStyle: "short" })}; open the link again after that.</span>
      </div>
      <div className="p-4 rounded-[12px] whitespace-pre-wrap text-[15px] leading-relaxed" style={{ background: "var(--surface)" }}>{msg.text || <span className="muted">(no text)</span>}</div>
      {msg.attachments.length > 0 && <ul className="list-none m-0 p-0 flex gap-2 flex-wrap" aria-label="Attachments">
        {msg.attachments.map((a) => <li key={a.index} className="chip"><FileText size={12} /> {a.filename} · {size(a.size)}
          {msg.allowDownload && <button className="ml-1 cursor-pointer bg-transparent border-0" aria-label={`Download ${a.filename}`} onClick={() => void download(a)}><Download size={12} /></button>}</li>)}
      </ul>}
      {!msg.allowDownload && msg.attachments.length > 0 && <span className="text-[12px] faint">{who} turned off downloads.</span>}
      {msg.replies.length > 0 && <section aria-label="Your replies" className="grid gap-2">
        <h2 className="text-[16px] font-bold m-0">Your replies</h2>
        {msg.replies.map((r, i) => <div key={i} className="p-3 rounded-[12px] text-[14px] whitespace-pre-wrap" style={{ background: "var(--surface-2)" }}><span className="text-[12px] muted block mb-1">{when(r.at)}</span>{r.text}</div>)}
      </section>}
      {msg.allowReply && <form className="grid gap-2" onSubmit={send}>
        <label htmlFor="portal-reply" className="font-bold flex items-center gap-2"><Reply size={14} /> Reply securely</label>
        <textarea id="portal-reply" className="input min-h-[120px]" value={reply} onChange={(e) => setReply(e.target.value)} placeholder={`Only ${who} will see this.`} />
        <button className="btn btn-primary justify-self-start" type="submit" disabled={busy || !reply.trim()}><Send size={14} /> {busy ? "Sending…" : "Send reply"}</button>
        {note && <span role="status" className="text-[13px] tone-success">{note}</span>}
      </form>}
      <Problem />
    </Frame>
  );
}
