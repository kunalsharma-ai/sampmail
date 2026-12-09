"use client";

import { useMemo, useState } from "react";
import { Check, ChevronLeft, ChevronRight, CircleAlert, CircleX, Monitor, Moon, Pause, Play, Plus, Smartphone, Users } from "lucide-react";
import { useStore } from "@/lib/store";
import { InfoButton, SimBadge } from "@/components/InfoButton";
import { LIVE } from "@/lib/api";
import { LiveCampaigns } from "./LiveCampaigns";

const fmt = (n: number) => n.toLocaleString("en-IN");

const CAMPAIGNS = [
  { id: "c1", name: "December panel newsletter", audience: "Active panellists (India)", status: "Scheduled", when: "12 Dec, 10:00 IST", sent: 0, open: null as number | null, click: null as number | null },
  { id: "c2", name: "Rewards redemption reminder", audience: "Points > 1,000, inactive 30 days", status: "Sending", when: "Started 17:20", sent: 18240, open: 31.2, click: 6.4 },
  { id: "c3", name: "Healthcare panel welcome series", audience: "MyHealthOpinions new joiners", status: "Sent", when: "2 Dec", sent: 4120, open: 48.9, click: 12.1 },
  { id: "c4", name: "Diwali greetings", audience: "All consented contacts", status: "Draft", when: "—", sent: 0, open: null, click: null },
];
const tone: Record<string, string> = { Scheduled: "tone-info", Sending: "tone-warn", Sent: "tone-ok", Draft: "", Paused: "tone-warn" };

const SEGMENTS = [
  { id: "active-in", name: "Active panellists (India)", total: 128400, consented: 121930, suppressed: 2140 },
  { id: "inactive", name: "Inactive 90+ days", total: 46200, consented: 39850, suppressed: 5320 },
  { id: "mho", name: "MyHealthOpinions members", total: 22900, consented: 22900, suppressed: 310 },
];

const STEPS = ["Audience", "Content", "Schedule", "Check & send"];

function Builder({ onExit }: { onExit: () => void }) {
  const { notify } = useStore();
  const [s, setS] = useState(0);
  const [seg, setSeg] = useState(SEGMENTS[0].id);
  const [subjectA, setSubjectA] = useState("Your December rewards are here, {{first_name}}");
  const [subjectB, setSubjectB] = useState("");
  const [heading, setHeading] = useState("New surveys, bigger rewards");
  const [body, setBody] = useState("This month we've added 14 new surveys in your interests. Complete three and earn a 200-point bonus.");
  const [cta, setCta] = useState("See my surveys");
  const [unsub, setUnsub] = useState(true);
  const [view, setView] = useState<"desktop" | "mobile" | "dark">("desktop");
  const [when, setWhen] = useState<"now" | "later" | "tz">("tz");
  const [speed, setSpeed] = useState(20000);
  const [cap, setCap] = useState(true);
  const S = SEGMENTS.find((x) => x.id === seg)!;
  const reach = S.consented - S.suppressed;

  const checks = useMemo(() => {
    const spammy = /free!!|100% guaranteed|act now|winner/i.test(subjectA + body);
    return [
      { label: "Every recipient has given consent", ok: true as boolean | "warn", note: `${fmt(S.total - S.consented)} contacts without consent are excluded automatically.` },
      { label: "Unsubscribe link included", ok: unsub ? true : false, note: unsub ? "One-click unsubscribe header and footer link." : "Required by law and by Gmail and Yahoo for bulk senders. Turn it back on." },
      { label: "Sender domain authenticated", ok: true, note: "SPF, DKIM and DMARC pass for frequentresearch.com." },
      { label: "Subject line", ok: spammy ? "warn" : subjectA.length > 70 ? "warn" : true, note: spammy ? "Contains phrases spam filters dislike." : subjectA.length > 70 ? "Over 70 characters; phones cut it off." : "Clear and a good length." },
      { label: "Links work", ok: true, note: "1 link checked: https://www.myfrequentrewards.example/surveys (200 OK, simulated)." },
      { label: "Sent from the marketing IP pool", ok: true, note: "Kept apart from one-time codes and receipts." },
    ];
  }, [S, unsub, subjectA, body]);
  const blocked = checks.some((c) => c.ok === false);

  const preview = (
    <div className="rounded-[16px] overflow-hidden mx-auto transition-all" style={{ width: view === "mobile" ? 340 : "100%", maxWidth: 600, background: view === "dark" ? "#121212" : "#ffffff", color: view === "dark" ? "#EDEDED" : "#1a1a1a", border: "1px solid var(--border)" }}>
      <div style={{ background: "linear-gradient(135deg,#315CF5,#875CFF)", padding: "22px 24px", color: "#fff", fontWeight: 800, fontSize: 18 }}>MyFrequentRewards</div>
      <div style={{ padding: 24, fontFamily: "Arial, Helvetica, sans-serif" }}>
        <div style={{ fontSize: view === "mobile" ? 22 : 26, fontWeight: 800, lineHeight: 1.2 }}>{heading || "Heading"}</div>
        <p style={{ fontSize: 15, lineHeight: 1.6, margin: "12px 0 20px" }}>Hi Priya, {body}</p>
        <span style={{ display: "inline-block", background: "#315CF5", color: "#fff", padding: "12px 22px", borderRadius: 10, fontWeight: 700 }}>{cta || "Button"}</span>
        {unsub && <p style={{ fontSize: 12, opacity: 0.65, marginTop: 28 }}>You get this because you joined the MyFrequentRewards panel. <u>Unsubscribe</u> · <u>Preferences</u></p>}
      </div>
    </div>
  );

  return (
    <div className="max-w-[1240px] mx-auto">
      <button className="btn btn-sm btn-ghost mb-2" onClick={onExit}><ChevronLeft size={15} /> All campaigns</button>
      <div className="flex items-center gap-3 flex-wrap"><h1 className="text-[30px] font-extrabold">New campaign</h1><SimBadge /></div>
      <ol className="list-none p-0 m-0 mt-4 flex gap-1.5 scroll-x pb-1" aria-label="Progress">
        {STEPS.map((x, i) => (
          <li key={x}><button onClick={() => setS(i)} aria-current={i === s ? "step" : undefined} className="px-3 h-9 rounded-full text-[13px] font-semibold border cursor-pointer flex items-center gap-1.5 shrink-0"
            style={{ borderColor: i === s ? "var(--accent-2)" : "var(--border)", background: i === s ? "var(--surface-2)" : "transparent" }}>{i < s ? <Check size={13} className="tone-ok" /> : i + 1} {x}</button></li>
        ))}
      </ol>

      <div className="grid gap-4 mt-4 lg:grid-cols-[1fr_minmax(0,560px)]">
        <section className="glass p-5 grid gap-4 content-start">
          {s === 0 && (<>
            <h2 className="text-[20px] font-bold">Who should receive it?</h2>
            <div className="grid gap-2" role="radiogroup">
              {SEGMENTS.map((g) => (
                <button key={g.id} role="radio" aria-checked={seg === g.id} onClick={() => setSeg(g.id)} className="text-left p-4 rounded-[16px] border cursor-pointer flex items-center gap-3"
                  style={{ borderColor: seg === g.id ? "var(--accent-2)" : "var(--border)", background: seg === g.id ? "var(--surface-2)" : "var(--surface)" }}>
                  <Users size={18} className="tone-info shrink-0" /><span className="flex-1"><b className="block">{g.name}</b><span className="text-[13px] muted">{fmt(g.total)} contacts</span></span>
                </button>
              ))}
            </div>
            <div className="grid grid-cols-3 gap-3 text-center">
              {[["In segment", S.total, ""], ["Without consent", -(S.total - S.consented), "tone-warn"], ["Suppressed", -S.suppressed, "tone-danger"]].map(([l, v, t]) => (
                <div key={l as string} className="p-3 rounded-[14px]" style={{ background: "var(--surface)" }}><div className={`font-bold text-[18px] ${t}`}>{(v as number) < 0 ? "−" : ""}{fmt(Math.abs(v as number))}</div><div className="text-[12px] muted">{l as string}</div></div>
              ))}
            </div>
            <div className="p-3 rounded-[14px] text-[15px]" style={{ background: "color-mix(in srgb, var(--ok) 10%, transparent)" }}>Will be sent to <b className="tone-ok">{fmt(reach)}</b> people. Unsubscribed, bounced and complained addresses are never included.</div>
          </>)}

          {s === 1 && (<>
            <h2 className="text-[20px] font-bold">What does it say?</h2>
            <div className="field"><label htmlFor="cp-sa">Subject line</label><input id="cp-sa" className="input" value={subjectA} onChange={(e) => setSubjectA(e.target.value)} /><div className="hint">{subjectA.length} characters. {"{{first_name}}"} is replaced for each person.</div></div>
            <div className="field"><label htmlFor="cp-sb">A/B test: second subject (optional)</label><input id="cp-sb" className="input" placeholder="Try a different subject on 10% of recipients" value={subjectB} onChange={(e) => setSubjectB(e.target.value)} />{subjectB && <div className="hint">10% get A, 10% get B. After 2 hours the subject with more opens goes to the other 80%.</div>}</div>
            <div className="field"><label htmlFor="cp-h">Heading</label><input id="cp-h" className="input" value={heading} onChange={(e) => setHeading(e.target.value)} /></div>
            <div className="field"><label htmlFor="cp-b">Message</label><textarea id="cp-b" className="input min-h-[110px]" value={body} onChange={(e) => setBody(e.target.value)} /></div>
            <div className="field"><label htmlFor="cp-c">Button text</label><input id="cp-c" className="input" value={cta} onChange={(e) => setCta(e.target.value)} /></div>
            <label className="flex items-center gap-3 cursor-pointer"><input type="checkbox" checked={unsub} onChange={(e) => setUnsub(e.target.checked)} className="w-5 h-5 accent-[var(--accent)]" /> Include unsubscribe link</label>
            <p className="text-[12px] faint m-0">The full drag-and-drop template studio (blocks, MJML, brand kits) is a later slice. This editor shows the flow.</p>
          </>)}

          {s === 2 && (<>
            <h2 className="text-[20px] font-bold">When should it go out?</h2>
            <div className="grid gap-2" role="radiogroup">
              {([["now", "Send now", "Starts as soon as it's approved."], ["later", "At a set time", "Everyone receives it at the same moment."], ["tz", "10:00 in each person's time zone", "Recommended. People in Dubai and Singapore get it at their 10:00, not yours."]] as const).map(([id, l, d]) => (
                <button key={id} role="radio" aria-checked={when === id} onClick={() => setWhen(id)} className="text-left p-4 rounded-[16px] border cursor-pointer"
                  style={{ borderColor: when === id ? "var(--accent-2)" : "var(--border)", background: when === id ? "var(--surface-2)" : "var(--surface)" }}><b className="block">{l}</b><span className="text-[13px] muted">{d}</span></button>
              ))}
            </div>
            <div className="field"><label htmlFor="cp-speed">Sending speed: <b>{fmt(speed)} per hour</b></label><input id="cp-speed" type="range" min={2000} max={100000} step={1000} value={speed} onChange={(e) => setSpeed(+e.target.value)} className="w-full accent-[var(--accent)]" /><div className="hint">About {Math.ceil(reach / speed)} hours for everyone. SampMail slows down by itself if a provider starts deferring.</div></div>
            <label className="flex items-start gap-3 cursor-pointer"><input type="checkbox" checked={cap} onChange={(e) => setCap(e.target.checked)} className="mt-1 w-5 h-5 accent-[var(--accent)]" /><span><b>Frequency cap</b><span className="block text-[13px] muted">Skip anyone who already got 2 marketing emails this week.</span></span></label>
          </>)}

          {s === 3 && (<>
            <h2 className="text-[20px] font-bold">Pre-send check</h2>
            <ul className="list-none p-0 m-0 grid gap-2">
              {checks.map((c) => (
                <li key={c.label} className="flex gap-3 p-3 rounded-[12px]" style={{ background: "var(--surface)" }}>
                  {c.ok === true ? <Check size={18} className="tone-ok shrink-0" /> : c.ok === "warn" ? <CircleAlert size={18} className="tone-warn shrink-0" /> : <CircleX size={18} className="tone-danger shrink-0" />}
                  <span><b className="block text-[14px]">{c.label}</b><span className="text-[13px] muted">{c.note}</span></span>
                </li>
              ))}
            </ul>
            <div className="glass p-4" style={{ borderRadius: 16 }}><b>Summary</b><div className="text-[14px] muted mt-1">{fmt(reach)} recipients · {when === "tz" ? "10:00 local time" : when === "now" ? "after approval" : "set time"} · {fmt(speed)}/hour{subjectB ? " · A/B subject test" : ""}{cap ? " · frequency cap on" : ""}</div></div>
            <p className="text-[13px] muted m-0">Campaigns over 10,000 recipients need approval from a Campaign Manager before they send.</p>
          </>)}
        </section>

        <section className="glass p-5 content-start grid gap-3">
          <div className="flex items-center gap-2 flex-wrap">
            <h2 className="text-[16px] font-bold flex-1">Preview</h2>
            <div className="tabs" role="tablist" aria-label="Preview">
              {([["desktop", Monitor], ["mobile", Smartphone], ["dark", Moon]] as const).map(([v, I]) => <button key={v} role="tab" aria-selected={view === v} className="tab flex items-center gap-1.5" onClick={() => setView(v)}><I size={14} />{v[0].toUpperCase() + v.slice(1)}</button>)}
            </div>
          </div>
          <div className="text-[13px] muted">Subject: <b className="text-[var(--ink)]">{subjectA.replace("{{first_name}}", "Priya")}</b></div>
          <div className="p-3 rounded-[16px] overflow-hidden" style={{ background: "color-mix(in srgb, var(--surface-solid) 60%, black)" }}>{preview}</div>
        </section>
      </div>

      <div className="flex items-center gap-2 mt-4">
        <button className="btn" disabled={s === 0} onClick={() => setS(s - 1)}><ChevronLeft size={16} /> Back</button>
        <span className="flex-1" />
        {s < 3 ? <button className="btn btn-primary" onClick={() => setS(s + 1)}>Continue <ChevronRight size={16} /></button>
          : <button className="btn btn-primary" disabled={blocked} onClick={() => { notify("Prototype: approval request recorded on this page only. Campaign sending arrives in Phase 6."); onExit(); }}>Request approval</button>}
      </div>
    </div>
  );
}

export function Campaigns() {
  return LIVE ? <LiveCampaigns /> : <DemoCampaigns />;
}

function DemoCampaigns() {
  const [building, setBuilding] = useState(false);
  const [list, setList] = useState(CAMPAIGNS);
  if (building) return <Builder onExit={() => setBuilding(false)} />;
  const toggle = (id: string) => setList((l) => l.map((c) => (c.id === id ? { ...c, status: c.status === "Sending" ? "Paused" : "Sending" } : c)));
  return (
    <div className="max-w-[1240px] mx-auto">
      <div className="flex items-center gap-3 flex-wrap">
        <h1 className="text-[32px] font-extrabold">Campaigns</h1><InfoButton id="campaigns" /><SimBadge />
        <span className="flex-1" />
        <button className="btn btn-primary" data-tour="cp-create" onClick={() => setBuilding(true)}><Plus size={16} /> Create campaign</button>
      </div>
      <p className="muted mt-1 max-w-[760px]">Newsletters and announcements to people who agreed to hear from you. Consent, unsubscribes and sending speed are handled for you.</p>
      <div className="grid gap-3 mt-5">
        {list.map((c) => (
          <article key={c.id} className="glass lum-border p-4 grid gap-3 sm:grid-cols-[1fr_auto] items-center">
            <div>
              <div className="flex items-center gap-2 flex-wrap"><b className="text-[16px]">{c.name}</b><span className={`chip ${tone[c.status]}`}>{c.status === "Sending" && <span className="dot dot-live" />}{c.status}</span></div>
              <div className="text-[13px] muted mt-0.5">{c.audience} · {c.when}</div>
            </div>
            <div className="flex items-center gap-5 text-[13px]">
              {c.sent > 0 && <div><div className="font-bold text-[16px]">{fmt(c.sent)}</div><div className="faint">sent</div></div>}
              {c.open !== null && <div><div className="font-bold text-[16px]">{c.open}%</div><div className="faint">opened*</div></div>}
              {c.click !== null && <div><div className="font-bold text-[16px]">{c.click}%</div><div className="faint">clicked</div></div>}
              {(c.status === "Sending" || c.status === "Paused") && <button className="btn btn-sm" onClick={() => toggle(c.id)}>{c.status === "Sending" ? <><Pause size={14} /> Pause</> : <><Play size={14} /> Resume</>}</button>}
              {c.status === "Draft" && <button className="btn btn-sm" onClick={() => setBuilding(true)}>Continue editing</button>}
            </div>
          </article>
        ))}
      </div>
      <p className="text-[12px] faint mt-3">*Opens are estimates. Apple Mail Privacy Protection and image blocking make open rates unreliable; clicks are more trustworthy.</p>
    </div>
  );
}
