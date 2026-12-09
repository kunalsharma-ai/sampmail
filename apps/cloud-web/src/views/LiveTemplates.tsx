"use client";

import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { checkTemplate, renderHtml, renderText, variablesIn, type Template } from "@sampmail/email-builder";
import { ArrowLeft, Copy, History, Megaphone, Plus, RefreshCw, RotateCcw, Save, Send, Trash2, Zap } from "lucide-react";
import { useStore } from "@/lib/store";
import { useSession } from "@/lib/session";
import { api, ApiError, type MailModule, type MailTemplate } from "@/lib/api";
import { InfoButton } from "@/components/InfoButton";
import { STARTERS, StudioEditor } from "./TemplateStudio";

/** Live Template Studio: designs kept in SampMail with every version, used for campaigns, app templates and test sends. */

type Kind = "marketing" | "transactional";
type Doc = Pick<Template, "subject" | "preheader" | "blocks">;
interface Row { id: string; name: string; kind: Kind; version: number; subject: string; blocks: number; updated_at: string; updated_by: string | null }
interface Version { version: number; note: string | null; created_at: string; created_by: string | null }
interface Design { id: string; name: string; kind: Kind; doc: Doc; sample: Record<string, string>; version: number; updated_at: string; updated_by: string | null; versions: Version[]; changed?: boolean }
interface ContactList { id: string; name: string; subscribed: number }

/** Key-order-independent JSON: the server's stored copy comes back with its keys reordered. */
const canon = (v: unknown): string => Array.isArray(v) ? `[${v.map(canon).join(",")}]`
  : v && typeof v === "object" ? `{${Object.keys(v).sort().filter((k) => (v as Record<string, unknown>)[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canon((v as Record<string, unknown>)[k])}`).join(",")}}`
  : JSON.stringify(v);
const CAMPAIGN_VARS = ["name", "first_name", "email", "unsubscribe_url"];
const errText = (e: unknown) => (e as ApiError).message ?? "Something went wrong.";
const when = (s: string) => new Date(s).toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const BLANK: { kind: Kind; t: Template; sample: Record<string, string> } = { kind: "marketing", sample: { first_name: "Priya" }, t: { name: "Blank", subject: "", preheader: "", blocks: [
  { id: "h1", type: "header", brand: "Your brand", color: "#315CF5" },
  { id: "t1", type: "text", text: "Hi {{first_name}}," },
  { id: "f1", type: "footer", text: "You receive this because you signed up with us.", unsubscribe: true },
] } };
const STARTS: Record<string, typeof BLANK> = { blank: BLANK, ...STARTERS };

export function LiveTemplates() {
  const { orgId, org } = useSession();
  const canEdit = ["owner", "admin", "developer", "member"].includes(org?.role ?? "");
  const [rows, setRows] = useState<Row[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const load = useCallback(async () => { try { setRows(await api<Row[]>("GET", `/orgs/${orgId}/designs`)); setErr(null); } catch (e) { setErr(errText(e)); } }, [orgId]);
  useEffect(() => { void load(); }, [load]);

  return (
    <div className="max-w-[1400px] mx-auto">
      <div className="flex items-center gap-3 flex-wrap">
        <h1 className="text-[30px] font-extrabold">Template Studio</h1><InfoButton id="templates" />
        <span className="chip tone-ok"><span className="dot" /> Live</span>
      </div>
      <p className="muted mt-1 max-w-[820px]">Build emails from blocks. The output is email-client-safe HTML and plain text, checked before use. Every save is kept as a version, and a finished design can start a campaign or become a template your apps send.</p>
      {open ? <Editor id={open} canEdit={canEdit} onBack={() => { setOpen(null); void load(); }} onOpen={setOpen} />
        : creating ? <Create onDone={(id) => { setCreating(false); if (id) setOpen(id); }} />
        : (
          <div className="grid gap-3 mt-5">
            <div className="flex gap-2">{canEdit && <button className="btn btn-primary" onClick={() => setCreating(true)}><Plus size={16} /> New template</button>}
              <button className="btn" onClick={() => void load()} aria-label="Refresh"><RefreshCw size={16} /></button></div>
            {err && <div role="alert" className="glass p-4 tone-danger">{err}</div>}
            {rows && rows.length === 0 && <div className="glass p-6 text-center grid gap-2 justify-items-center"><b>No templates yet</b><span className="muted text-[14px] max-w-[480px]">Start from a blank design or one of the starters (one-time code, invoice, survey invitation).</span></div>}
            {rows && rows.length > 0 && (
              <section className="glass p-2 scroll-x" aria-label="Templates">
                <table className="w-full text-[14px] border-collapse min-w-[640px]">
                  <thead><tr className="text-left muted text-[13px]"><th className="p-3 font-semibold">Name</th><th className="p-3 font-semibold">Type</th><th className="p-3 font-semibold">Subject</th><th className="p-3 font-semibold text-right">Version</th><th className="p-3 font-semibold">Last saved</th></tr></thead>
                  <tbody>{rows.map((r) => (
                    <tr key={r.id} className="border-t border-[var(--border)] cursor-pointer hover:bg-[var(--surface)]" onClick={() => setOpen(r.id)}>
                      <td className="p-3"><button className="bg-transparent border-0 p-0 font-semibold cursor-pointer text-left text-[var(--ink)]" onClick={() => setOpen(r.id)}>{r.name}</button></td>
                      <td className="p-3"><span className="chip">{r.kind === "marketing" ? "Marketing" : "Transactional"}</span></td>
                      <td className="p-3 muted truncate max-w-[340px]">{r.subject || "(no subject)"}</td>
                      <td className="p-3 text-right">v{r.version}</td>
                      <td className="p-3 muted text-[13px] whitespace-nowrap">{when(r.updated_at)}{r.updated_by ? ` · ${r.updated_by}` : ""}</td>
                    </tr>
                  ))}</tbody>
                </table>
              </section>
            )}
          </div>
        )}
    </div>
  );
}

function Create({ onDone }: { onDone: (id: string | null) => void }) {
  const { orgId } = useSession();
  const [name, setName] = useState("");
  const [start, setStart] = useState("blank");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true);
    const s = STARTS[start];
    try {
      const d = await api<Design>("POST", `/orgs/${orgId}/designs`, { name, kind: s.kind, doc: { subject: s.t.subject, preheader: s.t.preheader, blocks: s.t.blocks }, sample: s.sample });
      onDone(d.id);
    } catch (e2) { setErr(errText(e2)); setBusy(false); }
  };
  return (
    <form className="glass p-5 mt-5 grid gap-4 max-w-[640px]" onSubmit={submit}>
      <button type="button" className="btn btn-sm justify-self-start" onClick={() => onDone(null)}><ArrowLeft size={14} /> All templates</button>
      <h2 className="text-[20px] font-bold">New template</h2>
      <div className="field"><label htmlFor="ds-name">Name</label><input id="ds-name" className="input" value={name} onChange={(e) => setName(e.target.value)} required maxLength={120} placeholder="e.g. Survey invitation" /></div>
      <fieldset className="grid gap-2 border-0 p-0 m-0"><legend className="font-semibold text-[14px] mb-1">Start from</legend>
        {Object.keys(STARTS).map((k) => (
          <label key={k} className="flex items-center gap-2 text-[14px] cursor-pointer"><input type="radio" name="start" checked={start === k} onChange={() => setStart(k)} className="w-4 h-4" />
            <b>{k === "blank" ? "Blank" : STARTS[k].t.name}</b><span className="muted">· {STARTS[k].kind === "marketing" ? "marketing" : "transactional"}</span></label>
        ))}
      </fieldset>
      {err && <div role="alert" className="tone-danger text-[14px]">{err}</div>}
      <div><button className="btn btn-primary" disabled={busy || !name.trim()}>Create</button></div>
    </form>
  );
}

function Editor({ id, canEdit, onBack, onOpen }: { id: string; canEdit: boolean; onBack: () => void; onOpen: (id: string) => void }) {
  const { orgId } = useSession();
  const { notify } = useStore();
  const [d, setD] = useState<Design | null>(null);
  const [name, setName] = useState("");
  const [t, setT] = useState<Template | null>(null);
  const [sample, setSample] = useState<Record<string, string>>({});
  const [kind, setKind] = useState<Kind>("marketing");
  const [note, setNote] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [gen, setGen] = useState(0);

  const take = useCallback((x: Design) => { setD(x); setName(x.name); setKind(x.kind); setSample(x.sample); setT({ name: x.name, ...x.doc }); setGen((g) => g + 1); }, []);
  const load = useCallback(async () => { try { take(await api<Design>("GET", `/orgs/${orgId}/designs/${id}`)); setErr(null); } catch (e) { setErr(errText(e)); } }, [orgId, id, take]);
  useEffect(() => { void load(); }, [load]);

  const doc = (x: Template): Doc => ({ subject: x.subject, preheader: x.preheader, blocks: x.blocks });
  const dirty = !!(d && t) && (name !== d.name || kind !== d.kind || canon(doc(t)) !== canon(d.doc) || canon(sample) !== canon(d.sample));

  const save = async () => {
    if (!d || !t) return;
    setBusy(true);
    try {
      const x = await api<Design>("PUT", `/orgs/${orgId}/designs/${id}`, { name, kind, doc: doc(t), sample, note: note.trim() || undefined, baseVersion: d.version });
      take(x); setNote(""); setErr(null); notify(x.changed ? `Saved as version ${x.version}.` : "No changes to save.");
    } catch (e) { setErr(errText(e)); } finally { setBusy(false); }
  };
  const restore = async (v: number) => {
    if (dirty && !window.confirm("You have unsaved changes. Restore anyway? Your changes will be lost.")) return;
    try { const x = await api<Design>("POST", `/orgs/${orgId}/designs/${id}/versions/${v}/restore`); take(x); notify(`Version ${v} restored as version ${x.version}.`); } catch (e) { setErr(errText(e)); }
  };
  const duplicate = async () => { try { const x = await api<Design>("POST", `/orgs/${orgId}/designs/${id}/duplicate`); onOpen(x.id); notify(`Copied as “${x.name}”.`); } catch (e) { setErr(errText(e)); } };
  const remove = async () => {
    if (!d || !window.confirm(`Delete “${d.name}” and all its versions? Campaigns and app templates made from it keep working.`)) return;
    try { await api("DELETE", `/orgs/${orgId}/designs/${id}`); notify("Template deleted."); onBack(); } catch (e) { setErr(errText(e)); }
  };

  if (!d || !t) return <div className="mt-5">{err ? <div role="alert" className="glass p-4 tone-danger">{err}</div> : <p className="muted">Loading…</p>}</div>;
  return (
    <div className="grid gap-3 mt-4">
      <div className="flex gap-2 flex-wrap items-end">
        <button className="btn btn-sm" onClick={() => { if (!dirty || window.confirm("Leave without saving your changes?")) onBack(); }}><ArrowLeft size={14} /> All templates</button>
        <div className="field grow min-w-[220px] max-w-[420px]"><label htmlFor="ds-title">Name</label><input id="ds-title" className="input" value={name} onChange={(e) => setName(e.target.value)} maxLength={120} disabled={!canEdit} /></div>
        <span className="chip self-center">v{d.version}</span>
        {dirty ? <span className="chip tone-warn self-center"><span className="dot" /> Unsaved changes</span> : <span className="text-[12px] faint self-center">Saved {when(d.updated_at)}{d.updated_by ? ` by ${d.updated_by}` : ""}</span>}
        <span className="flex-1" />
        {canEdit && <><button className="btn btn-sm" onClick={() => void duplicate()}><Copy size={14} /> Duplicate</button><button className="btn btn-sm" onClick={() => void remove()}><Trash2 size={14} /> Delete</button></>}
      </div>
      {err && <div role="alert" className="glass p-4 tone-danger">{err}</div>}
      <StudioEditor key={gen} t={t} setT={(f) => setT((x) => (typeof f === "function" ? f(x!) : f))} sample={sample} setSample={setSample} kind={kind} setKind={setKind}
        actions={(issues) => canEdit && (
          <div className="grid gap-2 mt-2">
            <div className="field"><label htmlFor="ds-note">What changed (optional)</label><input id="ds-note" className="input" value={note} onChange={(e) => setNote(e.target.value)} maxLength={200} placeholder="e.g. Shorter subject" /></div>
            <button className="btn btn-primary" disabled={busy || !dirty || !name.trim()} onClick={() => void save()}><Save size={15} /> Save version {d.version + 1}</button>
            {issues.some((s) => s.level === "error") && <span className="text-[12px] faint">You can save drafts with problems; fix them before using the template.</span>}
          </div>
        )}
        extra={<>
          <Use t={t} sample={sample} kind={kind} name={name} canEdit={canEdit} />
          <div className="glass p-4 grid gap-2">
            <b className="flex items-center gap-2"><History size={15} /> Versions</b>
            <ul className="list-none m-0 p-0 grid gap-1.5 max-h-[260px] overflow-auto" aria-label="Versions">
              {d.versions.map((v) => (
                <li key={v.version} className="text-[13px] flex gap-2 items-center">
                  <span className="chip">v{v.version}</span>
                  <span className="flex-1 muted min-w-0">{v.note || "Saved"} · {v.created_by ?? "someone"}, {when(v.created_at)}</span>
                  {canEdit && v.version !== d.version && <button className="icon-btn" style={{ width: 28, height: 28 }} aria-label={`Restore version ${v.version}`} title="Restore" onClick={() => void restore(v.version)}><RotateCcw size={13} /></button>}
                </li>
              ))}
            </ul>
            <span className="text-[12px] faint">Restoring saves the old design as a new version, so nothing is lost. The latest 100 versions are kept.</span>
          </div>
        </>} />
    </div>
  );
}

/** Use the design: a test email, a campaign draft, or a template an app sends by name. All from the editor's current state. */
function Use({ t, sample, kind, name, canEdit }: { t: Template; sample: Record<string, string>; kind: Kind; name: string; canEdit: boolean }) {
  const { orgId, me } = useSession();
  const { go, notify } = useStore();
  const [modules, setModules] = useState<MailModule[]>([]);
  const [lists, setLists] = useState<ContactList[]>([]);
  const [mode, setMode] = useState<"test" | "campaign" | "app">("test");
  const [moduleId, setModuleId] = useState("");
  const [to, setTo] = useState(me?.email ?? "");
  const [listId, setListId] = useState("");
  const [slug, setSlug] = useState("");
  const [existing, setExisting] = useState<MailTemplate[]>([]);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api<MailModule[]>("GET", `/orgs/${orgId}/modules`).then((m) => { setModules(m); setModuleId((x) => x || m[0]?.id || ""); }).catch(() => setModules([]));
    api<ContactList[]>("GET", `/orgs/${orgId}/lists`).then((l) => { setLists(l); setListId((x) => x || l[0]?.id || ""); }).catch(() => setLists([]));
  }, [orgId]);
  useEffect(() => { setSlug((s) => s || name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60)); }, [name]);
  useEffect(() => { if (mode === "app" && moduleId) api<MailTemplate[]>("GET", `/orgs/${orgId}/modules/${moduleId}/templates`).then(setExisting).catch(() => setExisting([])); }, [mode, moduleId, orgId]);
  useEffect(() => setMsg(null), [mode]);

  const errors = useMemo(() => checkTemplate(t, kind).filter((i) => i.level === "error"), [t, kind]);
  const vars = variablesIn(t);
  const notForCampaign = vars.filter((v) => !CAMPAIGN_VARS.includes(v));
  const hasOtp = t.blocks.some((b) => b.type === "otp");
  const replacing = existing.find((x) => x.slug === slug);
  const run = async (fn: () => Promise<string>) => { setBusy(true); setMsg(null); try { setMsg({ ok: true, text: await fn() }); } catch (e) { setMsg({ ok: false, text: errText(e) }); } finally { setBusy(false); } };

  const test = () => run(async () => {
    const data = { ...sample, unsubscribe_url: "#" };
    const subject = t.subject.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (m, k) => data[k as keyof typeof data] ?? m);
    const r = await api<{ id: string; status: string }>("POST", `/orgs/${orgId}/modules/${moduleId}/test-send`, { to, content: { subject: `[Test] ${subject}`, html: renderHtml(t, data), text: renderText(t, data) }, vars: {} });
    return r.status === "suppressed" ? `${to} is on the suppression list, so it wasn't sent.` : `Test queued to ${to} with your sample data. Its unsubscribe link is a dummy.`;
  });
  const campaign = () => run(async () => {
    await api("POST", `/orgs/${orgId}/campaigns`, { name, moduleId, listId, subject: t.subject, html: renderHtml(t), text: renderText(t) });
    notify("Campaign draft created from this template."); go("campaigns");
    return "Campaign draft created.";
  });
  const appTemplate = () => run(async () => {
    if (replacing && !window.confirm(`Replace the app template “${slug}”? Apps sending it will use the new design straight away.`)) throw new ApiError(0, "cancelled", "Not replaced.");
    await api("PUT", `/orgs/${orgId}/modules/${moduleId}/templates/${slug}`, { kind: hasOtp ? "otp" : "transactional", subject: t.subject, html: renderHtml(t), text: renderText(t) });
    const m = modules.find((x) => x.id === moduleId);
    return `Saved as “${slug}” for ${m?.name}. Apps send it with {"template": "${slug}", "vars": {${vars.filter((v) => v !== "unsubscribe_url").map((v) => `"${v}": …`).join(", ")}}}.`;
  });

  const blocked = errors.length > 0 ? "Fix the problems under Checks first." : null;
  return (
    <div className="glass p-4 grid gap-3">
      <b>Use this design</b>
      <div className="tabs" role="tablist" aria-label="Use">
        <button role="tab" aria-selected={mode === "test"} className="tab flex items-center gap-1.5" onClick={() => setMode("test")}><Send size={13} /> Test</button>
        <button role="tab" aria-selected={mode === "campaign"} className="tab flex items-center gap-1.5" onClick={() => setMode("campaign")}><Megaphone size={13} /> Campaign</button>
        <button role="tab" aria-selected={mode === "app"} className="tab flex items-center gap-1.5" onClick={() => setMode("app")}><Zap size={13} /> App template</button>
      </div>
      {modules.length === 0 ? <p className="text-[13px] muted m-0">Add a sender in Transactional Emails first; every email goes out through one.</p> : (
        <div className="field"><label htmlFor="use-mod">Send from</label><select id="use-mod" value={moduleId} onChange={(e) => setModuleId(e.target.value)}>{modules.map((m) => <option key={m.id} value={m.id}>{m.name} · {m.from_email}</option>)}</select></div>
      )}
      {mode === "test" && <>
        <div className="field"><label htmlFor="use-to">Send a test to</label><input id="use-to" type="email" className="input" value={to} onChange={(e) => setTo(e.target.value)} /></div>
        <button className="btn" disabled={busy || !moduleId || !to || !!blocked} onClick={() => void test()}><Send size={14} /> Send test</button>
        <span className="text-[12px] faint">Uses your sample data and counts toward the sender's limits. Needs Developer or Admin.</span>
      </>}
      {mode === "campaign" && <>
        {kind !== "marketing" && <p className="text-[13px] tone-warn m-0">This is a transactional design. Campaigns are for marketing email; switch the type if that's what it is.</p>}
        {lists.length === 0 ? <p className="text-[13px] muted m-0">Create a contact list in Campaigns first.</p> : (
          <div className="field"><label htmlFor="use-list">To list</label><select id="use-list" value={listId} onChange={(e) => setListId(e.target.value)}>{lists.map((l) => <option key={l.id} value={l.id}>{l.name} · {l.subscribed} subscribed</option>)}</select></div>
        )}
        {notForCampaign.length > 0 && <p className="text-[13px] tone-warn m-0">Campaigns only fill {"{{first_name}}, {{name}}, {{email}} and {{unsubscribe_url}}"}. Replace {notForCampaign.map((v) => `{{${v}}}`).join(", ")} with real text first.</p>}
        <button className="btn" disabled={busy || !canEdit || !moduleId || !listId || !!blocked || notForCampaign.length > 0 || kind !== "marketing"} onClick={() => void campaign()}><Megaphone size={14} /> Create campaign draft</button>
        <span className="text-[12px] faint">Makes a draft you can review, test and schedule in Campaigns. Later edits here don't change it.</span>
      </>}
      {mode === "app" && <>
        <div className="field"><label htmlFor="use-slug">Template name your apps use</label><input id="use-slug" className="input mono" value={slug} onChange={(e) => setSlug(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ""))} maxLength={60} /></div>
        {replacing && <p className="text-[13px] tone-warn m-0">This sender already has a “{slug}” template. Saving replaces it.</p>}
        {kind !== "transactional" && <p className="text-[13px] tone-warn m-0">App templates are for transactional email (codes, receipts, alerts). Switch the type if that's what it is.</p>}
        <button className="btn" disabled={busy || !moduleId || slug.length < 2 || !!blocked || kind !== "transactional"} onClick={() => void appTemplate()}><Zap size={14} /> {replacing ? "Replace app template" : "Save as app template"}</button>
        <span className="text-[12px] faint">{hasOtp ? "Saved as a one-time-code template: it must contain {{code}}, and codes are hidden in logs." : "Your app fills the placeholders when it sends."} Needs Developer or Admin.</span>
      </>}
      {blocked && <span className="text-[12px] tone-danger">{blocked}</span>}
      {msg && <div role="status" className={`text-[13px] ${msg.ok ? "tone-ok" : "tone-danger"} break-words`}>{msg.text}</div>}
    </div>
  );
}
