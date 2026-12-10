"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Download, FileSearch, ShieldOff, Timer, UserX } from "lucide-react";
import { useStore } from "@/lib/store";
import { useSession } from "@/lib/session";
import { api, ApiError } from "@/lib/api";

interface PrivacySettings {
  messageBodyDays: number; messageRecordDays: number;
  requests: { id: string; kind: "export" | "erase"; subject_hash: string; summary: Record<string, number> | null; created_at: string; requested_by: string | null }[];
}

const when = (s: string) => new Date(s).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
const Err = ({ err }: { err: ApiError | null }) => err ? <div role="alert" className="text-[14px] tone-danger">{err.fields.length ? err.fields.map((f) => f.problem).join(" ") : err.message}</div> : null;

/** Saves data the API returned as a JSON file on the person's device. */
function download(name: string, data: unknown) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
  const a = document.createElement("a"); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
const stamp = () => new Date().toISOString().slice(0, 10);

/** Settings → Your data: export everything SampMail holds about your account, or delete it. */
export function AccountData() {
  const { me, logout } = useSession();
  const { notify } = useStore();
  const [busy, setBusy] = useState<"" | "export" | "delete">("");
  const [open, setOpen] = useState(false);
  const [confirmEmail, setConfirmEmail] = useState(""); const [password, setPassword] = useState("");
  const [err, setErr] = useState<ApiError | null>(null);
  if (!me) return null;
  const usesPassword = (me.signedInWith ?? "password") === "password";
  const exportNow = async () => {
    setBusy("export"); setErr(null);
    try { download(`sampmail-account-${stamp()}.json`, await api("GET", "/me/export")); notify("Your account data was downloaded."); }
    catch (e) { setErr(e as ApiError); } finally { setBusy(""); }
  };
  const remove = async (e: FormEvent) => {
    e.preventDefault(); setBusy("delete"); setErr(null);
    try { await api("POST", "/me/delete", { confirmEmail, ...(usesPassword ? { password } : {}) }); notify("Your account was deleted."); await logout(); }
    catch (x) { setErr(x as ApiError); setBusy(""); }
  };
  return (
    <section className="mt-7 glass p-5 grid gap-3 max-w-[820px]" aria-labelledby="your-data">
      <h2 id="your-data" className="text-[20px] font-bold m-0">Your data</h2>
      <p className="m-0 muted text-[14px]">Download a copy of what SampMail keeps about your account: profile, organisations, sign-in sessions, passkeys, your activity in audit logs and your use of AI tools. Mail in your mailbox is exported from My Email or any IMAP app.</p>
      <div className="flex gap-3 flex-wrap">
        <button className="btn" onClick={() => void exportNow()} disabled={busy !== ""}><Download size={14} /> {busy === "export" ? "Preparing…" : "Download my data"}</button>
        {!open && <button className="btn tone-danger" onClick={() => setOpen(true)}><UserX size={14} /> Delete my account</button>}
      </div>
      {open && (
        <form className="grid gap-3 p-4 rounded-[12px]" style={{ background: "var(--surface)", borderLeft: "3px solid var(--danger)" }} onSubmit={remove} aria-label="Delete my account" noValidate>
          <p className="m-0 text-[14px]">This removes your sign-in, sessions, passkeys and memberships straight away and can&rsquo;t be undone. Organisations keep their audit logs, which show your actions under an anonymous id. If you&rsquo;re the only owner of an organisation, make someone else an owner first.</p>
          <div className="field"><label htmlFor="del-email">Type your email address ({me.email})</label><input id="del-email" className="input" autoComplete="off" value={confirmEmail} onChange={(e) => setConfirmEmail(e.target.value)} /></div>
          {usesPassword && <div className="field"><label htmlFor="del-pw">Your password</label><input id="del-pw" className="input" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} /></div>}
          <Err err={err} />
          <div className="flex gap-3 flex-wrap">
            <button className="btn btn-primary" type="submit" disabled={busy !== "" || confirmEmail.trim().toLowerCase() !== me.email.toLowerCase() || (usesPassword && !password)}>{busy === "delete" ? "Deleting…" : "Delete my account for good"}</button>
            <button className="btn" type="button" onClick={() => { setOpen(false); setErr(null); }}>Cancel</button>
          </div>
        </form>
      )}
      {!open && <Err err={err} />}
    </section>
  );
}

/** Security → Privacy: how long sent-mail records are kept, and export or erase one person's data (GDPR / DPDP requests). */
export function OrgPrivacy({ orgId }: { orgId: string }) {
  const { notify } = useStore();
  const [s, setS] = useState<PrivacySettings | null>(null);
  const [body, setBody] = useState(90); const [record, setRecord] = useState(400);
  const [email, setEmail] = useState(""); const [confirm, setConfirm] = useState("");
  const [err, setErr] = useState<ApiError | null>(null); const [busy, setBusy] = useState("");
  const load = useCallback(async () => {
    try { const x = await api<PrivacySettings>("GET", `/orgs/${orgId}/privacy`); setS(x); setBody(x.messageBodyDays); setRecord(x.messageRecordDays); }
    catch (e) { setErr(e as ApiError); }
  }, [orgId]);
  useEffect(() => { void load(); }, [load]);
  const run = async (what: string, fn: () => Promise<void>) => { setBusy(what); setErr(null); try { await fn(); } catch (e) { setErr(e as ApiError); } finally { setBusy(""); } };
  const save = () => run("save", async () => { const x = await api<PrivacySettings>("PUT", `/orgs/${orgId}/privacy/retention`, { messageBodyDays: body, messageRecordDays: record }); setS(x); notify("Sent-mail retention saved. Old records are cleared about once an hour."); });
  const exportPerson = () => run("export", async () => { download(`sampmail-person-${stamp()}.json`, await api("POST", `/orgs/${orgId}/privacy/export`, { email })); notify(`Data about ${email} was downloaded.`); await load(); });
  const erase = () => run("erase", async () => {
    const r = await api<{ contacts: number; messagesAnonymised: number; queuedStopped: number; conversations: number }>("POST", `/orgs/${orgId}/privacy/erase`, { email, confirm });
    notify(`Erased ${email}: ${r.contacts} contact record(s), ${r.messagesAnonymised} message(s) anonymised, ${r.conversations} conversation(s) deleted. The address is now blocked from future mail.`);
    setEmail(""); setConfirm(""); await load();
  });
  if (!s) return <section className="glass p-5 mt-4"><Err err={err} />{!err && <span className="muted" role="status">Loading…</span>}</section>;
  const validEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
  return (
    <>
      <section className="glass p-5 mt-4 grid gap-3 max-w-[820px]" aria-labelledby="priv-ret">
        <h2 id="priv-ret" className="text-[18px] font-bold m-0 flex items-center gap-2"><Timer size={18} /> Keep sent-mail records</h2>
        <p className="m-0 muted text-[14px]">For mail sent through the API, campaigns and automations. After the first period the message content is cleared and only who, when and what happened is kept. After the second the record is deleted. Mailboxes have their own rules on the Retention tab.</p>
        <div className="flex gap-4 flex-wrap items-end">
          <div className="field"><label htmlFor="priv-body">Clear message content after (days)</label><input id="priv-body" className="input w-[140px]" inputMode="numeric" value={body} onChange={(e) => setBody(Number(e.target.value.replace(/\D/g, "")) || 0)} /></div>
          <div className="field"><label htmlFor="priv-rec">Delete the record after (days)</label><input id="priv-rec" className="input w-[140px]" inputMode="numeric" value={record} onChange={(e) => setRecord(Number(e.target.value.replace(/\D/g, "")) || 0)} /></div>
          <button className="btn btn-primary" onClick={() => void save()} disabled={busy !== "" || (body === s.messageBodyDays && record === s.messageRecordDays)}>{busy === "save" ? "Saving…" : "Save"}</button>
        </div>
        <p className="m-0 text-[13px] faint">Content: 1 to 3,650 days. Records: 30 to 3,650 days, and at least as long as content.</p>
      </section>

      <section className="glass p-5 mt-4 grid gap-3 max-w-[820px]" aria-labelledby="priv-person">
        <h2 id="priv-person" className="text-[18px] font-bold m-0 flex items-center gap-2"><FileSearch size={18} /> A person&rsquo;s data</h2>
        <p className="m-0 muted text-[14px]">When someone asks what you hold about them, or asks you to delete it (GDPR articles 15 and 17, DPDP Act sections 11 and 12), enter their email address. Export gives their contact record, list memberships, consent, mail you sent them, shared inbox conversations and automation history. Erase deletes those, anonymises sent-mail records, stops queued mail and blocks the address so it isn&rsquo;t mailed again.</p>
        <div className="field max-w-[420px]"><label htmlFor="priv-email">Their email address</label><input id="priv-email" className="input" type="email" autoComplete="off" value={email} onChange={(e) => setEmail(e.target.value)} /></div>
        <div className="flex gap-3 flex-wrap items-end">
          <button className="btn" onClick={() => void exportPerson()} disabled={busy !== "" || !validEmail}><Download size={14} /> {busy === "export" ? "Exporting…" : "Export their data"}</button>
          <div className="field"><label htmlFor="priv-confirm">Type ERASE to allow erasing</label><input id="priv-confirm" className="input w-[140px]" autoComplete="off" value={confirm} onChange={(e) => setConfirm(e.target.value)} /></div>
          <button className="btn tone-danger" onClick={() => void erase()} disabled={busy !== "" || !validEmail || confirm !== "ERASE"}><ShieldOff size={14} /> {busy === "erase" ? "Erasing…" : "Erase their data"}</button>
        </div>
        <Err err={err} />
      </section>

      <section className="glass p-5 mt-4 grid gap-2 max-w-[820px]" aria-labelledby="priv-log">
        <h2 id="priv-log" className="text-[18px] font-bold m-0">Request log</h2>
        <p className="m-0 muted text-[13px]">Kept as proof that requests were handled. Addresses are stored only as a one-way fingerprint.</p>
        {s.requests.length === 0 ? <p className="m-0 muted">No requests yet.</p> : (
          <div className="scroll-x"><table className="w-full text-[14px]">
            <thead><tr className="text-left muted"><th scope="col" className="py-1 pr-3">When</th><th scope="col" className="py-1 pr-3">Request</th><th scope="col" className="py-1 pr-3">Fingerprint</th><th scope="col" className="py-1 pr-3">By</th><th scope="col" className="py-1">Result</th></tr></thead>
            <tbody>{s.requests.map((r) => (
              <tr key={r.id} className="border-t border-[var(--border)]">
                <td className="py-1 pr-3 whitespace-nowrap">{when(r.created_at)}</td>
                <td className="py-1 pr-3">{r.kind === "erase" ? "Erase" : "Export"}</td>
                <td className="py-1 pr-3 font-mono text-[12px]">{r.subject_hash.slice(0, 12)}</td>
                <td className="py-1 pr-3">{r.requested_by ?? "deleted account"}</td>
                <td className="py-1 text-[13px] muted">{r.summary ? Object.entries(r.summary).map(([k, v]) => `${k} ${v}`).join(", ") : ""}</td>
              </tr>))}</tbody>
          </table></div>
        )}
      </section>
    </>
  );
}
