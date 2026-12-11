"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import QRCode from "qrcode";
import { Fingerprint, KeyRound, LogOut, ShieldCheck, Trash2 } from "lucide-react";
import { useStore } from "@/lib/store";
import { useSession } from "@/lib/session";
import { api, ApiError, type Session } from "@/lib/api";
import { addPasskey, passkeysSupported } from "@/lib/passkeys";

/** Account security on real data: MFA setup and signed-in sessions. */
export function LiveSecurity() {
  const { notify } = useStore();
  const { me, refresh } = useSession();
  const [setup, setSetup] = useState<{ secret: string; qr: string } | null>(null);
  const [code, setCode] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [newCodesFor, setNewCodesFor] = useState(false);
  const makeCodes = async (e: FormEvent) => {
    e.preventDefault(); setErr(null);
    try { const r = await api<{ recoveryCodes: string[] }>("POST", "/auth/mfa/recovery-codes", { code: code.replace(/\s/g, "") }); setCodes(r.recoveryCodes); setCode(""); setNewCodesFor(false); await refresh(); notify("New recovery codes made. The old ones no longer work."); }
    catch (x) { const a = x as ApiError; setErr(a.field("code") ?? a.message); }
  };

  const loadSessions = useCallback(async () => { try { setSessions(await api<Session[]>("GET", "/auth/sessions")); } catch { /* shown as empty */ } }, []);
  useEffect(() => { void loadSessions(); }, [loadSessions]);

  const start = async () => {
    setErr(null);
    try {
      const r = await api<{ secret: string; otpauthUri: string }>("POST", "/auth/mfa/setup");
      setSetup({ secret: r.secret, qr: await QRCode.toDataURL(r.otpauthUri, { margin: 1, width: 200 }) });
    } catch (x) { setErr((x as ApiError).message); }
  };

  const enable = async (e: FormEvent) => {
    e.preventDefault(); setErr(null);
    try { const r = await api<{ recoveryCodes: string[] }>("POST", "/auth/mfa/enable", { code: code.replace(/\s/g, "") }); setSetup(null); setCode(""); setCodes(r.recoveryCodes); await refresh(); notify("MFA is on. Save your recovery codes now."); }
    catch (x) { const a = x as ApiError; setErr(a.field("code") ?? a.message); }
  };

  const revoke = async (s: Session) => {
    try { await api("DELETE", `/auth/sessions/${s.id}`); notify("Signed out that device."); await loadSessions(); }
    catch (x) { notify((x as ApiError).message); }
  };

  return (
    <section className="mt-7 grid gap-4 lg:grid-cols-2">
      <div className="glass p-5 grid gap-3 content-start">
        <h2 className="text-[20px] font-bold flex items-center gap-2"><ShieldCheck size={20} /> Two-step sign-in (MFA)</h2>
        {me?.mfaEnabled ? (
          <>
            <p className="m-0 text-[14px]"><span className="chip tone-ok mr-2">On</span>You enter a code from your authenticator app when you sign in.</p>
            {codes ? <RecoveryCodes codes={codes} onDone={() => setCodes(null)} /> : (
              <div className="grid gap-2">
                <p className="m-0 text-[14px] muted">Recovery codes left: <b className={(me.recoveryCodesLeft ?? 0) <= 2 ? "tone-warn" : ""}>{me.recoveryCodesLeft ?? 0}</b> of 10. Each one signs you in once if you lose your phone.</p>
                {newCodesFor ? (
                  <form className="flex gap-2 items-end flex-wrap" onSubmit={makeCodes}>
                    <div className="field"><label htmlFor="rc-code">Code from your authenticator app</label>
                      <input id="rc-code" className="input w-[160px]" inputMode="numeric" autoComplete="one-time-code" maxLength={7} value={code} onChange={(e) => setCode(e.target.value)} aria-invalid={!!err} aria-describedby={err ? "rc-err" : undefined} /></div>
                    <button className="btn btn-primary" type="submit">Make new codes</button>
                    <button className="btn" type="button" onClick={() => { setNewCodesFor(false); setErr(null); }}>Cancel</button>
                    {err && <span id="rc-err" className="text-[13px] tone-danger w-full">{err}</span>}
                  </form>
                ) : <button className="btn btn-sm justify-self-start" onClick={() => setNewCodesFor(true)}>Make new recovery codes</button>}
              </div>
            )}
          </>
        ) : setup ? (
          <form className="grid gap-3" onSubmit={enable}>
            <ol className="text-[14px] m-0 pl-5 grid gap-1" style={{ listStyle: "decimal" }}>
              <li>Open an authenticator app (Google Authenticator, Microsoft Authenticator, 1Password and others work).</li>
              <li>Scan this code, or type the key by hand.</li>
              <li>Enter the 6-digit code it shows.</li>
            </ol>
            <img src={setup.qr} alt="QR code to add SampMail to your authenticator app" width={200} height={200} className="rounded-[12px] bg-white p-2" />
            <div className="text-[13px]"><span className="muted">Key: </span><span className="mono break-all">{setup.secret.match(/.{1,4}/g)?.join(" ")}</span></div>
            <div className="field"><label htmlFor="mfa-code">6-digit code</label>
              <input id="mfa-code" className="input" inputMode="numeric" autoComplete="one-time-code" maxLength={7} value={code} onChange={(e) => setCode(e.target.value)} aria-invalid={!!err} aria-describedby={err ? "mfa-err" : undefined} />
              {err && <span id="mfa-err" className="text-[13px] tone-danger">{err}</span>}</div>
            <button className="btn btn-primary justify-self-start" type="submit"><KeyRound size={15} /> Turn on MFA</button>
          </form>
        ) : (
          <>
            <p className="m-0 text-[14px] muted">Off. With MFA, a stolen password isn't enough to get into your account.</p>
            {err && <span className="text-[13px] tone-danger">{err}</span>}
            <button className="btn btn-primary justify-self-start" onClick={start}><KeyRound size={15} /> Set up MFA</button>
          </>
        )}
      </div>

      <Passkeys />

      <div className="glass p-5 grid gap-2 content-start">
        <h2 className="text-[20px] font-bold">Where you're signed in</h2>
        {sessions.map((s) => (
          <div key={s.id} className="p-3 rounded-[12px] flex gap-3 items-start flex-wrap" style={{ background: "var(--surface)" }}>
            <div className="flex-1 min-w-[180px]">
              <div className="text-[14px] font-semibold">{(s.user_agent ?? "Unknown device").slice(0, 60)}{s.current && <span className="chip tone-ok ml-2">This device</span>}{s.state === "mfa_pending" && <span className="chip tone-warn ml-2">Waiting for code</span>}</div>
              <div className="text-[12px] muted">{s.ip ?? "unknown IP"} · last active {new Date(s.last_seen_at).toLocaleString()}</div>
            </div>
            {!s.current && <button className="btn btn-sm" onClick={() => revoke(s)}><LogOut size={14} /> Sign out</button>}
          </div>
        ))}
        {sessions.length === 0 && <p className="muted text-[14px] m-0">Loading…</p>}
      </div>
    </section>
  );
}

interface Passkey { id: string; name: string; rp_id: string; device_type: string | null; backed_up: boolean | null; created_at: string; last_used_at: string | null }

/** Passkeys: sign in with the device's screen lock instead of a password, or use one instead of the code. */
function Passkeys() {
  const { notify } = useStore();
  const { refresh } = useSession();
  const [list, setList] = useState<Passkey[] | null>(null);
  const [name, setName] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const supported = passkeysSupported();
  const load = useCallback(async () => { try { setList(await api<Passkey[]>("GET", "/auth/passkeys")); } catch (x) { setErr((x as ApiError).message); } }, []);
  useEffect(() => { void load(); }, [load]);
  const add = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setErr(null);
    try { await addPasskey(name.trim() || "Passkey"); setName(""); await load(); await refresh(); notify("Passkey added. Next time, choose “Sign in with a passkey”."); }
    catch (x) { setErr((x as ApiError).message); } finally { setBusy(false); }
  };
  const remove = async (k: Passkey) => {
    if (!window.confirm(`Remove the passkey “${k.name}”? You won't be able to sign in with it any more.`)) return;
    try { await api("DELETE", `/auth/passkeys/${k.id}`); await load(); await refresh(); notify("Passkey removed."); } catch (x) { setErr((x as ApiError).message); }
  };
  return (
    <div className="glass p-5 grid gap-3 content-start">
      <h2 className="text-[20px] font-bold flex items-center gap-2"><Fingerprint size={20} /> Passkeys</h2>
      <p className="m-0 text-[14px] muted">Sign in with your fingerprint, face or device PIN instead of a password. Passkeys can't be phished, so they also count as two-step sign-in.</p>
      {list?.map((k) => (
        <div key={k.id} className="p-3 rounded-[12px] flex gap-3 items-center flex-wrap" style={{ background: "var(--surface)" }}>
          <div className="flex-1 min-w-[180px]"><div className="text-[14px] font-semibold">{k.name}{k.backed_up && <span className="chip ml-2">Synced</span>}</div>
            <div className="text-[12px] muted">For {k.rp_id} · added {new Date(k.created_at).toLocaleDateString()}{k.last_used_at ? ` · last used ${new Date(k.last_used_at).toLocaleString()}` : " · not used yet"}</div></div>
          <button className="btn btn-sm" aria-label={`Remove passkey ${k.name}`} onClick={() => void remove(k)}><Trash2 size={14} /> Remove</button>
        </div>
      ))}
      {supported ? (
        <form className="flex gap-2 flex-wrap items-end" onSubmit={add}>
          <div className="field flex-1 min-w-[180px]"><label htmlFor="pk-name">Name this device</label><input id="pk-name" className="input" placeholder="e.g. Work laptop" value={name} onChange={(e) => setName(e.target.value)} maxLength={60} /></div>
          <button className="btn btn-primary" disabled={busy}><Fingerprint size={15} /> {busy ? "Waiting for your device…" : "Add a passkey"}</button>
        </form>
      ) : <p className="m-0 text-[13px] faint">This browser or address can't use passkeys. Open SampMail by its web address in a current browser.</p>}
      {err && <div role="alert" className="tone-danger text-[14px]">{err}</div>}
    </div>
  );
}

/** Shown once, right after the codes are made: they can't be seen again. */
function RecoveryCodes({ codes, onDone }: { codes: string[]; onDone: () => void }) {
  const { notify } = useStore();
  const text = `SampMail recovery codes\nEach code works once. Keep them somewhere safe, away from your phone.\n\n${codes.join("\n")}\n`;
  const download = () => {
    const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
    const a = document.createElement("a"); a.href = url; a.download = "sampmail-recovery-codes.txt"; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return (
    <div className="grid gap-3 p-4 rounded-[12px]" style={{ background: "var(--surface)", borderLeft: "3px solid var(--warn, #E7C58B)" }} role="region" aria-label="Your recovery codes">
      <p className="m-0 text-[14px] font-semibold">Save these recovery codes now. You won&rsquo;t see them again.</p>
      <p className="m-0 text-[13px] muted">If you lose your phone, each code signs you in once in place of an authenticator code. Keep them in a password manager or printed somewhere safe.</p>
      <ul className="list-none m-0 p-0 grid grid-cols-2 gap-1 mono text-[15px]">{codes.map((c) => <li key={c}>{c}</li>)}</ul>
      <div className="flex gap-2 flex-wrap">
        <button className="btn btn-sm" onClick={() => { void navigator.clipboard?.writeText(text).then(() => notify("Recovery codes copied.")); }}>Copy</button>
        <button className="btn btn-sm" onClick={download}>Download</button>
        <button className="btn btn-sm btn-primary" onClick={onDone}>I&rsquo;ve saved them</button>
      </div>
    </div>
  );
}
