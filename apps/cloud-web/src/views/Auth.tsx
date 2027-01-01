"use client";

import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { useBrand } from "@/lib/brand";
import { Building2, Fingerprint, KeyRound, Mail, ShieldCheck } from "lucide-react";
import { passkeyMfa, passkeySignIn, passkeysSupported } from "@/lib/passkeys";
import { ApiError, api, serverMeta } from "@/lib/api";
import { ssoProblem, useSession } from "@/lib/session";
import { LanguagePicker } from "@/components/LanguagePicker";
import { t, msg, tx } from "@/lib/i18n";

export function Card({ title, sub, children }: { title: string; sub: string; children: ReactNode }) {
  const brand = useBrand();
  return (
    <div className="min-h-dvh grid place-items-center p-4">
      <div className="sm-aurora" aria-hidden="true"><i /></div>
      <main className="glass glass-panel w-full max-w-[440px] p-6 sm:p-8 grid gap-4 fade-in">
        <div className="flex items-center gap-3">
          <div className="dim-icon" style={{ width: 40, height: 40, ["--c1" as string]: "#315CF5", ["--c2" as string]: "#00CFE8" }}><Mail size={20} /></div>
          <b className="display text-[22px]">{brand?.name ?? "SampMail"}</b>
        </div>
        <div><h1 className="text-[26px] font-extrabold">{title}</h1><p className="muted text-[14px] mt-1">{sub}</p></div>
        {children}
        <LanguagePicker compact />
      </main>
    </div>
  );
}

export function useForm() {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<ApiError | null>(null);
  const run = (fn: () => Promise<void>) => async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true); setErr(null);
    try { await fn(); } catch (x) { setErr(x instanceof ApiError ? x : new ApiError(0, "error", t("Something went wrong. Try again."))); } finally { setBusy(false); }
  };
  return { busy, err, run };
}

export function Field({ id, label, err, ...p }: { id: string; label: string; err?: string } & React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input id={id} className="input" aria-invalid={!!err} aria-describedby={err ? `${id}-err` : undefined} {...p} />
      {err && <span id={`${id}-err`} className="text-[13px] tone-danger">{err}</span>}
    </div>
  );
}

export const Problem = ({ err }: { err: ApiError | null }) =>
  err && !err.fields.length ? <div role="alert" className="p-3 rounded-[12px] text-[14px] tone-danger" style={{ background: "var(--surface)" }}>{err.message}</div> : null;

const SSO_PROBLEMS: Record<string, string> = {
  expired: msg("That sign-in took too long or was already used. Try again."),
  denied: msg("Your organisation's sign-in page didn't let you in. If that's unexpected, ask your IT team."),
  provider: msg("Your organisation's sign-in page answered in a way SampMail couldn't accept. Try again, or ask your IT team."),
  domain: msg("Your organisation's sign-in page returned an email address on a domain it hasn't verified in SampMail."),
  not_invited: msg("You don't have a SampMail account in this organisation yet. Ask an admin to invite you."),
  disabled: msg("This account has been turned off. Contact your administrator."),
  unverified_email: msg("Your organisation's sign-in page said your email address isn't verified."),
};

/** Takes the reason single sign-on stopped from the address (#sso_error=…), once. */
function takeSsoProblem() {
  if (typeof window === "undefined") return null;
  const code = new URLSearchParams(window.location.hash.slice(1)).get("sso_error") ?? ssoProblem.value;
  ssoProblem.value = null;
  if (!code) return null;
  if (window.location.hash.includes("sso_error")) history.replaceState(null, "", window.location.pathname + window.location.search);
  return t(SSO_PROBLEMS[code] ?? SSO_PROBLEMS.provider);
}

export function SignIn({ initialEmail = "", initialMode = "in", note }: { initialEmail?: string; initialMode?: "in" | "up"; note?: ReactNode } = {}) {
  const brand = useBrand();
  const { login, register, adopt } = useSession();
  const [canPasskey, setCanPasskey] = useState(false);
  useEffect(() => setCanPasskey(passkeysSupported()), []);
  const [mode, setMode] = useState<"in" | "up" | "forgot" | "sso">(initialMode);
  const [f, setF] = useState({ name: "", email: initialEmail, password: "" });
  const [sent, setSent] = useState<string | null>(null);
  const [canReset, setCanReset] = useState(false);
  const [canSso, setCanSso] = useState(false);
  const [ssoNote, setSsoNote] = useState<string | null>(null);
  useEffect(() => {
    serverMeta().then((m) => { setCanReset(m.passwordResetByEmail); setCanSso(!!m.sso); }).catch(() => setCanReset(false));
    const p = takeSsoProblem(); if (p) { setSsoNote(p); setMode("sso"); }
  }, []);
  const { busy, err, run } = useForm();
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement>) => setF({ ...f, [k]: e.target.value });

  const signIn = async () => {
    try { await login(f.email, f.password); } catch (e) {
      // The organisation signs people in through its own page: switch over, keeping the email.
      if (e instanceof ApiError && e.code === "sso_required") { setSsoNote(e.message); setMode("sso"); return; }
      throw e;
    }
  };
  const startSso = async () => {
    const r = await api<{ sso: boolean; url?: string; organisation?: string }>("POST", "/auth/sso/start", { email: f.email });
    if (!r.sso) throw new ApiError(400, "no_sso", t("Single sign-on isn't set up for this email's domain. Sign in with your password instead."));
    window.location.assign(r.url!);
  };

  if (mode === "sso") {
    return (
      <Card title={t("Sign in with SSO")} sub={t("Use your organisation's own sign-in page (Microsoft, Google Workspace, Okta…).")}>
        {ssoNote && <div role="status" className="p-3 rounded-[12px] text-[14px]" style={{ background: "var(--surface)" }}>{ssoNote}</div>}
        <form className="grid gap-3" onSubmit={run(startSso)} noValidate>
          <Field id="sso-email" label={t("Work email")} type="email" autoComplete="email" value={f.email} onChange={set("email")} err={err?.field("email")} autoFocus />
          <Problem err={err} />
          <button className="btn btn-primary justify-center" type="submit" disabled={busy || !f.email.trim()}><ShieldCheck size={16} /> {busy ? t("Opening your sign-in page…") : t("Continue")}</button>
        </form>
        <button className="btn btn-ghost justify-center" onClick={() => { setMode("in"); setSsoNote(null); }}>{t("Sign in with a password")}</button>
      </Card>
    );
  }

  if (mode === "forgot") {
    return (
      <Card title={t("Reset your password")} sub={t("Enter your email and we'll send you a link to choose a new password.")}>
        {sent ? <div role="status" className="p-3 rounded-[12px] text-[14px]" style={{ background: "var(--surface)" }}>{sent}</div> : (
          <form className="grid gap-3" onSubmit={run(async () => { const r = await api<{ message: string }>("POST", "/auth/password-reset", { email: f.email }); setSent(r.message); })} noValidate>
            <Field id="email" label={t("Work email")} type="email" autoComplete="email" value={f.email} onChange={set("email")} err={err?.field("email")} autoFocus />
            <Problem err={err} />
            <button className="btn btn-primary justify-center" type="submit" disabled={busy || !f.email.trim()}>{busy ? t("Sending…") : t("Send reset link")}</button>
          </form>
        )}
        <p className="text-[13px] muted m-0">{t("This is for your SampMail sign-in. The mailbox password you type in My Email or Outlook is separate.")}</p>
        <button className="btn justify-center" onClick={() => { window.location.hash = "mailbox-forgot"; }}><KeyRound size={16} /> {t("I forgot my mailbox password")}</button>
        <button className="btn btn-ghost justify-center" onClick={() => { setMode("in"); setSent(null); }}>{t("Back to sign in")}</button>
      </Card>
    );
  }

  return (
    <Card title={mode === "in" ? t("Sign in") : t("Create your account")} sub={mode === "in" ? (note ? t("Sign in to accept the invitation.") : t("Welcome back.")) : note ? t("Takes a minute. Then you can accept the invitation.") : t("Takes a minute. You can add your organisation next.")}>
      {note}
      <form className="grid gap-3" onSubmit={run(() => (mode === "in" ? signIn() : register(f.name, f.email, f.password)))} noValidate>
        {mode === "up" && <Field id="name" label={t("Your name")} autoComplete="name" value={f.name} onChange={set("name")} err={err?.field("name")} />}
        <Field id="email" label={t("Work email")} type="email" autoComplete="email" value={f.email} onChange={set("email")} err={err?.field("email")} />
        <Field id="password" label={t("Password")} type="password" autoComplete={mode === "in" ? "current-password" : "new-password"} value={f.password} onChange={set("password")} err={err?.field("password")} />
        {mode === "up" && !err?.field("password") && <span className="text-[13px] faint -mt-2">{t("At least 10 characters. A short sentence works well.")}</span>}
        <Problem err={err} />
        <button className="btn btn-primary justify-center" type="submit" disabled={busy}>{busy ? t("Please wait…") : mode === "in" ? t("Sign in") : t("Create account")}</button>
      </form>
      {mode === "in" && canPasskey && (
        <form onSubmit={run(async () => adopt(await passkeySignIn()))}>
          <button className="btn justify-center w-full" type="submit" disabled={busy}><Fingerprint size={16} /> {t("Sign in with a passkey")}</button>
        </form>
      )}
      {mode === "in" && canSso && <button className="btn justify-center" onClick={() => setMode("sso")}><ShieldCheck size={16} /> {t("Sign in with SSO")}</button>}
      {mode === "in" && canReset && <button className="btn btn-ghost justify-center" onClick={() => setMode("forgot")}>{t("Forgot your password?")}</button>}
      {brand && initialMode === "in"
        // On a reseller's own address, accounts come from the reseller's invitations rather than self sign-up.
        ? <p className="text-[13px] muted text-center m-0">{tx("New here? Ask {email} for an invitation.", { email: <a href={`mailto:${brand.supportEmail}`}>{brand.supportEmail}</a> })}</p>
        : <button className="btn btn-ghost justify-center" onClick={() => setMode(mode === "in" ? "up" : "in")}>{mode === "in" ? `New to ${brand?.name ?? "SampMail"}? Create an account` : t("Already have an account? Sign in")}</button>}
    </Card>
  );
}

export function MfaStep() {
  const { verifyMfa, logout, refresh } = useSession();
  const [code, setCode] = useState("");
  const { busy, err, run } = useForm();
  const [canPasskey, setCanPasskey] = useState(false);
  useEffect(() => setCanPasskey(passkeysSupported()), []);
  return (
    <Card title={t("Enter your code")} sub={t("Open your authenticator app and type the 6-digit code for SampMail. Lost your phone? Type one of your recovery codes instead.")}>
      <form className="grid gap-3" onSubmit={run(() => verifyMfa(code.replace(/\s/g, "")))}>
        <Field id="code" label={t("6-digit code or recovery code")} autoComplete="one-time-code" autoCapitalize="characters" spellCheck={false} maxLength={12} value={code} onChange={(e) => setCode(e.target.value)} err={err?.field("code")} autoFocus />
        <Problem err={err} />
        <button className="btn btn-primary justify-center" type="submit" disabled={busy}><KeyRound size={16} /> {busy ? t("Checking…") : t("Continue")}</button>
      </form>
      {canPasskey && <form onSubmit={run(async () => { await passkeyMfa(); await refresh(); })}><button className="btn justify-center w-full" type="submit" disabled={busy}><Fingerprint size={16} /> {t("Use a passkey instead")}</button></form>}
      <button className="btn btn-ghost justify-center" onClick={logout}>{t("Use a different account")}</button>
    </Card>
  );
}

export function CreateOrg() {
  const { refresh, selectOrg, logout, me } = useSession();
  const [name, setName] = useState("");
  const { busy, err, run } = useForm();
  return (
    <Card title={t("Set up your organisation")} sub={t("Signed in as {email}. Your organisation holds your domains, mailboxes and team.", { email: me?.email ?? "" })}>
      <form className="grid gap-3" onSubmit={run(async () => { const o = await api("POST", "/orgs", { name }); selectOrg(o.id); await refresh(); })}>
        <Field id="org" label={t("Organisation name")} placeholder={"Frequent Research"} value={name} onChange={(e) => setName(e.target.value)} err={err?.field("name")} />
        <Problem err={err} />
        <button className="btn btn-primary justify-center" type="submit" disabled={busy}><Building2 size={16} /> {busy ? t("Creating…") : t("Create organisation")}</button>
      </form>
      <button className="btn btn-ghost justify-center" onClick={logout}>{t("Sign out")}</button>
    </Card>
  );
}
