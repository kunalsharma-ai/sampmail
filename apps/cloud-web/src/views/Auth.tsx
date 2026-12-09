"use client";

import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { useBrand } from "@/lib/brand";
import { Building2, Fingerprint, KeyRound, Mail } from "lucide-react";
import { passkeyMfa, passkeySignIn, passkeysSupported } from "@/lib/passkeys";
import { ApiError, api, serverMeta } from "@/lib/api";
import { useSession } from "@/lib/session";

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
    try { await fn(); } catch (x) { setErr(x instanceof ApiError ? x : new ApiError(0, "error", "Something went wrong. Try again.")); } finally { setBusy(false); }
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

export function SignIn({ initialEmail = "", initialMode = "in", note }: { initialEmail?: string; initialMode?: "in" | "up"; note?: ReactNode } = {}) {
  const brand = useBrand();
  const { login, register, adopt } = useSession();
  const [canPasskey, setCanPasskey] = useState(false);
  useEffect(() => setCanPasskey(passkeysSupported()), []);
  const [mode, setMode] = useState<"in" | "up" | "forgot">(initialMode);
  const [f, setF] = useState({ name: "", email: initialEmail, password: "" });
  const [sent, setSent] = useState<string | null>(null);
  const [canReset, setCanReset] = useState(false);
  useEffect(() => { serverMeta().then((m) => setCanReset(m.passwordResetByEmail)).catch(() => setCanReset(false)); }, []);
  const { busy, err, run } = useForm();
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement>) => setF({ ...f, [k]: e.target.value });

  if (mode === "forgot") {
    return (
      <Card title="Reset your password" sub="Enter your email and we'll send you a link to choose a new password.">
        {sent ? <div role="status" className="p-3 rounded-[12px] text-[14px]" style={{ background: "var(--surface)" }}>{sent}</div> : (
          <form className="grid gap-3" onSubmit={run(async () => { const r = await api<{ message: string }>("POST", "/auth/password-reset", { email: f.email }); setSent(r.message); })} noValidate>
            <Field id="email" label="Work email" type="email" autoComplete="email" value={f.email} onChange={set("email")} err={err?.field("email")} autoFocus />
            <Problem err={err} />
            <button className="btn btn-primary justify-center" type="submit" disabled={busy || !f.email.trim()}>{busy ? "Sending…" : "Send reset link"}</button>
          </form>
        )}
        <button className="btn btn-ghost justify-center" onClick={() => { setMode("in"); setSent(null); }}>Back to sign in</button>
      </Card>
    );
  }

  return (
    <Card title={mode === "in" ? "Sign in" : "Create your account"} sub={mode === "in" ? (note ? "Sign in to accept the invitation." : "Welcome back.") : note ? "Takes a minute. Then you can accept the invitation." : "Takes a minute. You can add your organisation next."}>
      {note}
      <form className="grid gap-3" onSubmit={run(() => (mode === "in" ? login(f.email, f.password) : register(f.name, f.email, f.password)))} noValidate>
        {mode === "up" && <Field id="name" label="Your name" autoComplete="name" value={f.name} onChange={set("name")} err={err?.field("name")} />}
        <Field id="email" label="Work email" type="email" autoComplete="email" value={f.email} onChange={set("email")} err={err?.field("email")} />
        <Field id="password" label="Password" type="password" autoComplete={mode === "in" ? "current-password" : "new-password"} value={f.password} onChange={set("password")} err={err?.field("password")} />
        {mode === "up" && !err?.field("password") && <span className="text-[13px] faint -mt-2">At least 10 characters. A short sentence works well.</span>}
        <Problem err={err} />
        <button className="btn btn-primary justify-center" type="submit" disabled={busy}>{busy ? "Please wait…" : mode === "in" ? "Sign in" : "Create account"}</button>
      </form>
      {mode === "in" && canPasskey && (
        <form onSubmit={run(async () => adopt(await passkeySignIn()))}>
          <button className="btn justify-center w-full" type="submit" disabled={busy}><Fingerprint size={16} /> Sign in with a passkey</button>
        </form>
      )}
      {mode === "in" && canReset && <button className="btn btn-ghost justify-center" onClick={() => setMode("forgot")}>Forgot your password?</button>}
      {brand && initialMode === "in"
        // On a reseller's own address, accounts come from the reseller's invitations rather than self sign-up.
        ? <p className="text-[13px] muted text-center m-0">New here? Ask <a href={`mailto:${brand.supportEmail}`}>{brand.supportEmail}</a> for an invitation.</p>
        : <button className="btn btn-ghost justify-center" onClick={() => setMode(mode === "in" ? "up" : "in")}>{mode === "in" ? `New to ${brand?.name ?? "SampMail"}? Create an account` : "Already have an account? Sign in"}</button>}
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
    <Card title="Enter your code" sub="Open your authenticator app and type the 6-digit code for SampMail.">
      <form className="grid gap-3" onSubmit={run(() => verifyMfa(code.replace(/\s/g, "")))}>
        <Field id="code" label="6-digit code" inputMode="numeric" autoComplete="one-time-code" maxLength={7} value={code} onChange={(e) => setCode(e.target.value)} err={err?.field("code")} autoFocus />
        <Problem err={err} />
        <button className="btn btn-primary justify-center" type="submit" disabled={busy}><KeyRound size={16} /> {busy ? "Checking…" : "Continue"}</button>
      </form>
      {canPasskey && <form onSubmit={run(async () => { await passkeyMfa(); await refresh(); })}><button className="btn justify-center w-full" type="submit" disabled={busy}><Fingerprint size={16} /> Use a passkey instead</button></form>}
      <button className="btn btn-ghost justify-center" onClick={logout}>Use a different account</button>
    </Card>
  );
}

export function CreateOrg() {
  const { refresh, selectOrg, logout, me } = useSession();
  const [name, setName] = useState("");
  const { busy, err, run } = useForm();
  return (
    <Card title="Set up your organisation" sub={`Signed in as ${me?.email}. Your organisation holds your domains, mailboxes and team.`}>
      <form className="grid gap-3" onSubmit={run(async () => { const o = await api("POST", "/orgs", { name }); selectOrg(o.id); await refresh(); })}>
        <Field id="org" label="Organisation name" placeholder="Frequent Research" value={name} onChange={(e) => setName(e.target.value)} err={err?.field("name")} />
        <Problem err={err} />
        <button className="btn btn-primary justify-center" type="submit" disabled={busy}><Building2 size={16} /> {busy ? "Creating…" : "Create organisation"}</button>
      </form>
      <button className="btn btn-ghost justify-center" onClick={logout}>Sign out</button>
    </Card>
  );
}
