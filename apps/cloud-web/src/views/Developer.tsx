"use client";

import { useState } from "react";
import { Copy, KeyRound, Plus, RotateCcw, Trash2, Webhook } from "lucide-react";
import { useStore } from "@/lib/store";
import { InfoButton, SimBadge } from "@/components/InfoButton";
import { LIVE } from "@/lib/api";
import { LiveDeveloper } from "./LiveDeveloper";

type Tab = "keys" | "smtp" | "webhooks" | "code";

const KEYS = [
  { id: "k1", name: "MFR OTP (production)", prefix: "sm_live_…7f21", scopes: ["send:transactional"], last: "2 seconds ago", created: "14 Oct 2026", ips: "3 IPs" },
  { id: "k2", name: "Supply360 batch", prefix: "sm_live_…a90c", scopes: ["send:batch", "events:read"], last: "6 minutes ago", created: "2 Nov 2026", ips: "1 IP" },
  { id: "k3", name: "Old staging key", prefix: "sm_test_…11de", scopes: ["send:transactional"], last: "94 days ago", created: "1 Jun 2026", ips: "Any" },
];

const HOOK_LOG = [
  { t: "17:52:14", ev: "message.delivered", code: 200, ms: 84 },
  { t: "17:52:11", ev: "message.deferred", code: 200, ms: 91 },
  { t: "17:51:58", ev: "message.bounced", code: 200, ms: 77 },
  { t: "17:51:40", ev: "message.expired", code: 503, ms: 3000 },
];

const SNIPPETS: Record<string, string> = {
  curl: `curl https://api.sampmail.example/v1/messages \\
  -H "Authorization: Bearer $SAMPMAIL_KEY" \\
  -H "Idempotency-Key: otp-7731-1765302732" \\
  -H "Content-Type: application/json" \\
  -d '{
    "from": "verify@myfrequentrewards.com",
    "to": "user@example.com",
    "template": "otp",
    "vars": { "code": "482913", "minutes": 5 },
    "expires_in": 300
  }'`,
  node: `import { SampMail } from "@sampmail/node";

const sm = new SampMail(process.env.SAMPMAIL_KEY);

const { id } = await sm.messages.send({
  from: "verify@myfrequentrewards.com",
  to: "user@example.com",
  template: "otp",
  vars: { code: "482913", minutes: 5 },
  expiresIn: 300,
}, { idempotencyKey: "otp-7731-1765302732" });`,
  python: `from sampmail import SampMail
import os

sm = SampMail(os.environ["SAMPMAIL_KEY"])

msg = sm.messages.send(
    sender="verify@myfrequentrewards.com",
    to="user@example.com",
    template="otp",
    vars={"code": "482913", "minutes": 5},
    expires_in=300,
    idempotency_key="otp-7731-1765302732",
)`,
  php: `$sm = new SampMail\\Client(getenv('SAMPMAIL_KEY'));

$msg = $sm->messages->send([
  'from' => 'verify@myfrequentrewards.com',
  'to' => 'user@example.com',
  'template' => 'otp',
  'vars' => ['code' => '482913', 'minutes' => 5],
  'expires_in' => 300,
], ['idempotency_key' => 'otp-7731-1765302732']);`,
};

export function Developer() {
  return LIVE ? <LiveDeveloper /> : <DemoDeveloper />;
}

function DemoDeveloper() {
  const { notify } = useStore();
  const [tab, setTab] = useState<Tab>("keys");
  const [keys, setKeys] = useState(KEYS);
  const [lang, setLang] = useState("curl");
  const copy = (t: string) => { navigator.clipboard?.writeText(t).catch(() => {}); notify("Copied."); };

  return (
    <div className="max-w-[1240px] mx-auto">
      <div className="flex items-center gap-3 flex-wrap">
        <h1 className="text-[32px] font-extrabold">Developer Centre</h1><InfoButton id="transactional" /><SimBadge />
      </div>
      <p className="muted mt-1 max-w-[780px]">Connect your apps to SampMail with the REST API or SMTP, and get told what happened to every message with webhooks. All keys and secrets below are fake examples.</p>

      <div className="tabs mt-5 scroll-x" role="tablist" aria-label="Developer sections">
        {([["keys", "API keys"], ["smtp", "SMTP settings"], ["webhooks", "Webhooks"], ["code", "Code examples"]] as const).map(([k, l]) => <button key={k} role="tab" aria-selected={tab === k} className="tab" onClick={() => setTab(k)}>{l}</button>)}
      </div>

      {tab === "keys" && (
        <section className="glass p-5 mt-4 grid gap-2">
          <div className="flex items-center gap-2 flex-wrap mb-1">
            <h2 className="text-[18px] font-bold flex-1 flex items-center gap-2"><KeyRound size={18} /> API keys</h2>
            <button className="btn btn-sm btn-primary" onClick={() => notify("Prototype: a new key is shown once, then only its last 4 characters. Arrives in Phase 5.")}><Plus size={14} /> Create key</button>
          </div>
          {keys.map((k) => { const stale = k.last.includes("94 days"); return (
            <div key={k.id} className="p-3 rounded-[12px] flex gap-3 items-start flex-wrap" style={{ background: "var(--surface)", border: stale ? "1px solid var(--warn)" : "1px solid transparent" }}>
              <div className="flex-1 min-w-[220px]">
                <div className="font-semibold text-[14px]">{k.name} <span className="mono text-[12px] muted ml-1">{k.prefix}</span></div>
                <div className="flex gap-1.5 flex-wrap mt-1">{k.scopes.map((s) => <span key={s} className="chip mono text-[11px]">{s}</span>)}<span className="chip text-[11px]">Allowed from: {k.ips}</span></div>
                <div className={`text-[12px] mt-1 ${stale ? "tone-warn" : "muted"}`}>Last used {k.last} · created {k.created}{stale ? " · unused for 90+ days, consider revoking" : ""}</div>
              </div>
              <div className="flex gap-2">
                <button className="btn btn-sm" onClick={() => notify("Prototype: rotation keeps the old key working for 24 hours so you can deploy the new one.")}><RotateCcw size={14} /> Rotate</button>
                <button className="btn btn-sm btn-ghost" onClick={() => { setKeys(keys.filter((x) => x.id !== k.id)); notify(`Revoked ${k.name} (preview only). Logged in the audit log.`); }}><Trash2 size={14} /> Revoke</button>
              </div>
            </div>
          ); })}
          <p className="text-[12px] faint">Keys are stored hashed. SampMail can't show a key again after it's created.</p>
        </section>
      )}

      {tab === "smtp" && (
        <section className="glass p-5 mt-4 grid gap-3 max-w-[760px]">
          <h2 className="text-[18px] font-bold">SMTP settings</h2>
          <p className="text-[14px] muted m-0">For apps that can only send by SMTP (WordPress, older CRMs, printers). Each app should get its own username.</p>
          {[["Server", "smtp.sampmail.example"], ["Port", "587 (STARTTLS) or 465 (TLS)"], ["Username", "mfr-otp-prod"], ["Password", "Use an API key with send:transactional scope"], ["Encryption", "Required. Plain port 25 is not offered for apps."]].map(([k, v]) => (
            <div key={k} className="flex gap-3 items-center p-3 rounded-[12px] flex-wrap" style={{ background: "var(--surface)" }}>
              <span className="w-28 text-[13px] muted">{k}</span><span className="flex-1 mono text-[13px] break-all">{v}</span>
              {k !== "Password" && k !== "Encryption" && <button className="icon-btn" aria-label={`Copy ${k}`} onClick={() => copy(v)}><Copy size={15} /></button>}
            </div>
          ))}
        </section>
      )}

      {tab === "webhooks" && (
        <div className="grid gap-4 mt-4 lg:grid-cols-2">
          <section className="glass p-5 grid gap-3 content-start">
            <h2 className="text-[18px] font-bold flex items-center gap-2"><Webhook size={18} /> Endpoint</h2>
            <div className="p-3 rounded-[12px] mono text-[13px] break-all" style={{ background: "var(--surface)" }}>https://api.myfrequentrewards.example/hooks/sampmail</div>
            <div className="flex gap-1.5 flex-wrap">{["message.delivered", "message.deferred", "message.bounced", "message.expired", "message.complained", "message.opened"].map((e) => <span key={e} className="chip mono text-[11px]">{e}</span>)}</div>
            <div className="text-[13px] muted">Every request is signed with HMAC-SHA256 in the <span className="mono">SampMail-Signature</span> header, with a timestamp to stop replays. Failed deliveries are retried for 24 hours.</div>
            <div className="flex gap-2"><button className="btn btn-sm" onClick={() => notify("Prototype: a test event is sent to your endpoint in Phase 5.")}>Send test event</button><button className="btn btn-sm btn-ghost" onClick={() => notify("Prototype: the signing secret rotates with a 24-hour overlap.")}><RotateCcw size={14} /> Rotate secret</button></div>
          </section>
          <section className="glass p-5">
            <h2 className="text-[18px] font-bold mb-3">Recent deliveries</h2>
            <ul className="list-none p-0 m-0 grid gap-1.5">
              {HOOK_LOG.map((h) => (
                <li key={h.t + h.ev} className="flex gap-3 items-center p-2.5 rounded-[10px] text-[13px]" style={{ background: "var(--surface)" }}>
                  <span className="mono faint">{h.t}</span><span className="mono flex-1">{h.ev}</span>
                  <span className={`chip ${h.code === 200 ? "tone-ok" : "tone-danger"}`}>{h.code}</span><span className="muted w-16 text-right">{h.ms} ms</span>
                </li>
              ))}
            </ul>
            <p className="text-[13px] tone-warn mt-2">Your endpoint returned 503 once. SampMail retried it at 17:52:40 and got 200.</p>
          </section>
        </div>
      )}

      {tab === "code" && (
        <section className="glass p-5 mt-4 grid gap-3">
          <div className="flex items-center gap-2 flex-wrap">
            <h2 className="text-[18px] font-bold flex-1">Send a one-time code</h2>
            <div className="tabs" role="tablist" aria-label="Language">{Object.keys(SNIPPETS).map((l) => <button key={l} role="tab" aria-selected={lang === l} className="tab" onClick={() => setLang(l)}>{l === "curl" ? "cURL" : l === "node" ? "Node.js" : l === "python" ? "Python" : "PHP"}</button>)}</div>
          </div>
          <div className="relative">
            <pre className="mono text-[13px] p-4 rounded-[12px] overflow-x-auto m-0" style={{ background: "var(--surface)" }}>{SNIPPETS[lang]}</pre>
            <button className="icon-btn absolute top-2 right-2" aria-label="Copy code" onClick={() => copy(SNIPPETS[lang])}><Copy size={15} /></button>
          </div>
          <p className="text-[13px] muted m-0">The idempotency key means a retry from your app never sends the code twice. <span className="mono">expires_in</span> drops the code if it can't be delivered in time. SDK packages and the OpenAPI file are published in Phase 5; the names above are the planned ones.</p>
        </section>
      )}
    </div>
  );
}
