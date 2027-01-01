"use client";

import { useEffect, useState } from "react";
import { KeyRound, LifeBuoy, MailCheck, Trash2 } from "lucide-react";
import { ApiError } from "@/lib/api";
import { wm } from "@/lib/webmail";
import { useStore } from "@/lib/store";
import { t } from "@/lib/i18n";
import { Card, Field, Problem, useForm } from "./Auth";

/** A mailbox password is forgotten outside the mailbox: these three pages work without signing in to anything. */

const Note = ({ children }: { children: React.ReactNode }) => <div role="status" className="p-3 rounded-[12px] text-[14px]" style={{ background: "var(--surface)" }}>{children}</div>;

/** Asks for the reset link. `bare` leaves out the page around it, for use inside My Email. */
export function ForgotMailbox({ address: initial = "", onBack, bare = false }: { address?: string; onBack: () => void; bare?: boolean }) {
  const [address, setAddress] = useState(initial);
  const [sent, setSent] = useState<string | null>(null);
  const { busy, err, run } = useForm();
  const body = (
    <>
      {sent ? <Note>{sent}</Note> : (
        <form className="grid gap-3" noValidate onSubmit={run(async () => setSent((await wm<{ message: string }>("POST", "/password-reset", { address: address.trim() })).message))}>
          <Field id="forgot-address" label={t("Mailbox address")} type="email" autoComplete="username" value={address} onChange={(e) => setAddress(e.target.value)} err={err?.field("address")} autoFocus />
          <Problem err={err} />
          <button className="btn btn-primary justify-center" type="submit" disabled={busy || !address.trim()}>{busy ? t("Sending…") : t("Send reset link")}</button>
        </form>
      )}
      <button className="btn btn-ghost justify-center" onClick={onBack}>{t("Back to sign in")}</button>
    </>
  );
  const title = t("Reset your mailbox password"), sub = t("We'll send a link to the recovery email saved for your mailbox. No recovery email? Ask your administrator for a new password.");
  if (!bare) return <Card title={title} sub={sub}>{body}</Card>;
  return (
    <div className="max-w-[460px] mx-auto glass p-6 mt-6 grid gap-4">
      <div className="flex items-center gap-3"><KeyRound size={22} /><h1 className="text-[24px] font-extrabold m-0">{title}</h1></div>
      <p className="muted text-[14px] m-0">{sub}</p>
      {body}
    </div>
  );
}

export function ResetMailbox({ token, onDone, onAgain }: { token: string; onDone: () => void; onAgain: () => void }) {
  const [password, setPassword] = useState("");
  const [done, setDone] = useState<string | null>(null);
  const { busy, err, run } = useForm();
  if (done) {
    return (
      <Card title={t("Password changed")} sub={done}>
        <Note>{t("If you use S/MIME or PGP in My Email, add your certificate or key again: it was locked with the old password.")}</Note>
        <button className="btn btn-primary justify-center" onClick={onDone}>{t("Open My Email")}</button>
      </Card>
    );
  }
  if (err?.code === "invalid_token") {
    return (
      <Card title={t("Choose a new mailbox password")} sub={t("The link can't be used.")}>
        <Problem err={err} />
        <button className="btn btn-primary justify-center" onClick={onAgain}>{t("Ask for a new link")}</button>
      </Card>
    );
  }
  return (
    <Card title={t("Choose a new mailbox password")} sub={t("It replaces the old one everywhere: My Email, Outlook, your phone and any other mail app.")}>
      <form className="grid gap-3" noValidate onSubmit={run(async () => setDone((await wm<{ message: string }>("POST", "/password-reset/confirm", { token, password })).message))}>
        <Field id="mailbox-new-password" label={t("New password")} type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} err={err?.field("password")} autoFocus />
        {!err?.field("password") && <span className="text-[13px] faint -mt-2">{t("At least 10 characters. A short sentence works well.")}</span>}
        <Problem err={err} />
        <button className="btn btn-primary justify-center" type="submit" disabled={busy || !password}><KeyRound size={16} /> {busy ? t("Saving…") : t("Save new password")}</button>
      </form>
    </Card>
  );
}

/** A button rather than confirming on arrival: mail scanners open links, people press buttons. */
export function ConfirmRecovery({ token, onDone }: { token: string; onDone: () => void }) {
  const [done, setDone] = useState<string | null>(null);
  const { busy, err, run } = useForm();
  const dead = err?.code === "invalid_token";
  return (
    <Card title={done ? t("Recovery email confirmed") : t("Confirm your recovery email")} sub={done ?? (dead ? t("The link can't be used.") : t("If the mailbox password is ever forgotten, the link to choose a new one will come to this address."))}>
      <Problem err={err} />
      {done || dead ? <button className="btn btn-primary justify-center" onClick={onDone}>{t("Continue to SampMail")}</button> : (
        <form className="grid" onSubmit={run(async () => setDone((await wm<{ message: string }>("POST", "/recovery-email/confirm", { token })).message))}>
          <button className="btn btn-primary justify-center" type="submit" disabled={busy}><MailCheck size={16} /> {busy ? t("Please wait…") : t("Confirm this address")}</button>
        </form>
      )}
    </Card>
  );
}

interface Recovery { available: boolean; email: string | null; pending: string | null }

/** Mailbox settings → Recovery email. */
export function RecoveryTab({ onExpired }: { onExpired: () => void }) {
  const { notify } = useStore();
  const [r, setR] = useState<Recovery | null>(null);
  const [f, setF] = useState({ email: "", password: "" });
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const { busy, err, run } = useForm();
  const expired = (e: unknown) => { if (e instanceof ApiError && e.status === 401) onExpired(); else throw e; };
  useEffect(() => { wm<Recovery>("GET", "/recovery-email").then(setR).catch((e: ApiError) => (e.status === 401 ? onExpired() : setLoadErr(e.message))); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  if (loadErr) return <div role="alert" className="tone-danger text-[14px]">{loadErr}</div>;
  if (!r) return <span className="muted" role="status">{t("Loading…")}</span>;
  if (!r.available) return <p className="muted m-0">{t("Password reset by email isn't switched on for this server yet. If you forget your mailbox password, your administrator can set a new one.")}</p>;
  const save = run(async () => {
    try { const x = await wm<Recovery>("PUT", "/recovery-email", { email: f.email.trim(), password: f.password }); setR(x); setF({ email: "", password: "" }); notify(x.pending ? t("Confirmation link sent.") : t("Recovery email saved.")); } catch (e) { expired(e); }
  });
  const remove = run(async () => {
    try { setR(await wm<Recovery>("POST", "/recovery-email/remove", { password: f.password })); setF({ email: "", password: "" }); notify(t("Recovery email removed.")); } catch (e) { expired(e); }
  });
  return (
    <div className="grid gap-4 max-w-[560px]">
      <p className="m-0 text-[14px]">{t("If you forget your mailbox password, we send a link to this address so you can choose a new one. Use an address you can open without this mailbox, like a personal one.")}</p>
      {r.email && <div className="text-[14px]"><span className="chip tone-ok">{t("In use")}</span> <b className="break-all">{r.email}</b></div>}
      {r.pending && <div className="text-[14px] grid gap-1"><span><span className="chip tone-warn">{t("Waiting")}</span> <b className="break-all">{r.pending}</b></span><span className="muted">{t("Open the link we sent there to start using it. It works for 48 hours.")}</span></div>}
      {!r.email && !r.pending && <p className="m-0 text-[14px] tone-warn">{t("No recovery email yet. Only your administrator can help if you forget the password.")}</p>}
      <form className="grid gap-3" onSubmit={save} noValidate>
        <Field id="rec-email" label={r.email || r.pending ? t("New recovery email") : t("Recovery email")} type="email" autoComplete="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} err={err?.field("email")} />
        <Field id="rec-password" label={t("Mailbox password")} type="password" autoComplete="current-password" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} err={err?.field("password")} />
        <Problem err={err} />
        <div className="flex gap-2 flex-wrap">
          <button className="btn btn-primary" type="submit" disabled={busy || !f.email.trim() || !f.password}><MailCheck size={14} /> {busy ? t("Saving…") : t("Send confirmation link")}</button>
          {(r.email || r.pending) && <button className="btn" type="button" onClick={remove} disabled={busy || !f.password} title={f.password ? undefined : t("Type your mailbox password first.")}><Trash2 size={14} /> {t("Remove recovery email")}</button>}
        </div>
      </form>
    </div>
  );
}

const DISMISSED = "sampmail.recoveryAsked";
/** Asks once, in the open mailbox, for a recovery email: after the password is forgotten it's too late to add one. */
export function RecoveryNudge({ address, onAdd }: { address: string; onAdd: () => void }) {
  const [show, setShow] = useState(false);
  useEffect(() => {
    try { if (localStorage.getItem(`${DISMISSED}:${address}`)) return; } catch { /* ask anyway */ }
    wm<Recovery>("GET", "/recovery-email").then((r) => setShow(r.available && !r.email && !r.pending)).catch(() => undefined);
  }, [address]);
  if (!show) return null;
  const close = () => { try { localStorage.setItem(`${DISMISSED}:${address}`, "1"); } catch { /* blocked */ } setShow(false); };
  return (
    <div className="glass p-3 mt-3 text-[14px] flex items-center gap-2 flex-wrap">
      <LifeBuoy size={16} /><span className="flex-1 min-w-[200px]">{t("Add a recovery email, so you can choose a new password yourself if you forget this one.")}</span>
      <button className="btn btn-sm btn-primary" onClick={() => { setShow(false); onAdd(); }}>{t("Add recovery email")}</button>
      <button className="btn btn-sm" onClick={close}>{t("Not now")}</button>
    </div>
  );
}
