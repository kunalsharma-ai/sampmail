"use client";

import { useEffect, useState } from "react";
import { KeyRound, UserPlus } from "lucide-react";
import { api, ApiError } from "@/lib/api";
import { useSession } from "@/lib/session";
import { Card, Field, MfaStep, Problem, SignIn, useForm } from "./Auth";

/** Links from SampMail's own emails arrive as #reset=<token> or #invite=<token> (a fragment never reaches a server). */
export type AccountLink = { kind: "reset" | "invite"; token: string };

export function readAccountLink(): AccountLink | null {
  if (typeof window === "undefined") return null;
  const m = window.location.hash.match(/^#(reset|invite)=([A-Za-z0-9_%-]+)$/);
  return m ? { kind: m[1] as AccountLink["kind"], token: decodeURIComponent(m[2]) } : null;
}

/** Removes the link from the address bar and history, so the token isn't left behind. */
export function clearAccountLink() {
  history.replaceState(null, "", window.location.pathname + window.location.search);
}

export function ResetPassword({ token, onDone }: { token: string; onDone: () => void }) {
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [needCode, setNeedCode] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const { busy, err, run } = useForm();

  const submit = run(async () => {
    try {
      const r = await api<{ message: string }>("POST", "/auth/password-reset/confirm", { token, password, ...(needCode ? { code: code.replace(/\s/g, "") } : {}) });
      setDone(r.message);
    } catch (e) {
      if (e instanceof ApiError && e.code === "mfa_required") { setNeedCode(true); return; }
      throw e;
    }
  });

  if (done) {
    return (
      <Card title="Password changed" sub="Every device that was signed in has been signed out.">
        <div role="status" className="p-3 rounded-[12px] text-[14px]" style={{ background: "var(--surface)" }}>{done}</div>
        <button className="btn btn-primary justify-center" onClick={onDone}>Go to sign in</button>
      </Card>
    );
  }
  const dead = err?.code === "invalid_token";
  return (
    <Card title="Choose a new password" sub={needCode ? "Your account uses MFA, so enter a code from your authenticator app as well." : "Pick something you don't use anywhere else."}>
      {dead ? (
        <>
          <Problem err={err} />
          <button className="btn btn-primary justify-center" onClick={onDone}>Ask for a new link</button>
        </>
      ) : (
        <form className="grid gap-3" onSubmit={submit} noValidate>
          <Field id="new-password" label="New password" type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} err={err?.field("password")} autoFocus />
          {!err?.field("password") && <span className="text-[13px] faint -mt-2">At least 10 characters. A short sentence works well.</span>}
          {needCode && <Field id="reset-code" label="6-digit code" inputMode="numeric" autoComplete="one-time-code" maxLength={7} value={code} onChange={(e) => setCode(e.target.value)} err={err?.field("code")} />}
          <Problem err={err} />
          <button className="btn btn-primary justify-center" type="submit" disabled={busy || !password}><KeyRound size={16} /> {busy ? "Saving…" : "Save new password"}</button>
        </form>
      )}
    </Card>
  );
}

interface Invite { orgName: string; email: string; role: string; invitedBy: string | null; expiresAt: string; accountExists: boolean }
const ROLE: Record<string, string> = { owner: "Owner", admin: "Admin", billing: "Billing", developer: "Developer", member: "Member" };

export function InvitePage({ token, onDone }: { token: string; onDone: () => void }) {
  const session = useSession();
  const [inv, setInv] = useState<Invite | null>(null);
  const [loadErr, setLoadErr] = useState<ApiError | null>(null);
  const { busy, err, run } = useForm();

  useEffect(() => {
    api<Invite>("POST", "/invitations/lookup", { token }).then(setInv).catch((e) => setLoadErr(e as ApiError));
  }, [token]);

  if (loadErr) {
    return (
      <Card title="Invitation not available" sub="The link can't be used.">
        <Problem err={loadErr} />
        <button className="btn btn-primary justify-center" onClick={onDone}>Continue to SampMail</button>
      </Card>
    );
  }
  if (!inv || session.stage === "loading") return <div className="min-h-dvh grid place-items-center muted" role="status">Loading invitation…</div>;

  const summary = <div className="p-3 rounded-[12px] text-[14px]" style={{ background: "var(--surface)" }}>{inv.invitedBy ? `${inv.invitedBy} invited ` : "You're invited: "}<b>{inv.email}</b> to join <b>{inv.orgName}</b> as {ROLE[inv.role] ?? inv.role}.</div>;

  if (session.stage === "signed-out") {
    return <SignIn initialEmail={inv.email} initialMode={inv.accountExists ? "in" : "up"} note={summary} />;
  }
  if (session.stage === "mfa") return <MfaStep />;

  const mine = session.me?.email.toLowerCase() === inv.email.toLowerCase();
  const accept = run(async () => {
    const r = await api<{ orgId: string }>("POST", "/invitations/accept", { token });
    session.selectOrg(r.orgId);
    await session.refresh();
    onDone();
  });
  return (
    <Card title={`Join ${inv.orgName}`} sub={mine ? "Accept to add this organisation to your account." : `You're signed in as ${session.me?.email}.`}>
      {summary}
      {mine ? (
        <form className="grid gap-3" onSubmit={accept}>
          <Problem err={err} />
          <button className="btn btn-primary justify-center" type="submit" disabled={busy}><UserPlus size={16} /> {busy ? "Joining…" : "Accept invitation"}</button>
        </form>
      ) : (
        <>
          <div role="alert" className="p-3 rounded-[12px] text-[14px] tone-warn" style={{ background: "var(--surface)" }}>This invitation is for {inv.email}. Sign out and sign in with that email to accept it.</div>
          <button className="btn btn-primary justify-center" onClick={() => void session.logout()}>Sign out</button>
        </>
      )}
      <button className="btn btn-ghost justify-center" onClick={onDone}>Not now</button>
    </Card>
  );
}
