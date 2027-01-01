"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { ArrowLeft, Archive, Flag, Inbox, LogOut, Mail, MailOpen, Paperclip, PenSquare, RefreshCw, Reply, ReplyAll, Forward, Search, Send, Trash2, X, FileText, Image as ImageIcon, Save, Pencil, Settings as SettingsIcon, Clock, AlarmClock, Lock, ShieldAlert, ShieldCheck, Bookmark, ListTodo } from "lucide-react";
import { ApiError, serverMeta, type ServerMeta } from "@/lib/api";
import { keep, offline } from "@/lib/offline";
import { CalendarView, ContactsView, NotesView, TasksView } from "@/views/MailWorkspace";
import { BookmarksView, PeopleView, PromisesView, TaskFromMail } from "@/views/MailExtras";
import { ScheduledList, SnoozedList, WhenPicker, fmt } from "@/views/MailLater";
import { store, wm } from "@/lib/webmail";
import { MailSettings, type MailPrefs, type SettingsTab } from "@/views/MailSettings";
import { ForgotMailbox, RecoveryNudge } from "@/views/MailboxRecovery";
import { BackupList, ConfidentialList, HeldList, ThreatBanner, type Threat } from "@/views/MailSecurity";
import { hasRemoteImages, mailDoc } from "@/lib/mail-html";
import { cleanHtml, htmlForSending, htmlToPlain, isBlank, quoteBlock, textToHtml, withDefaultFont } from "@/lib/html-edit";
import { HtmlEditor } from "@/components/HtmlEditor";
import { useSession } from "@/lib/session";
import { useStore } from "@/lib/store";
import { takeMailto } from "@/lib/mailto";
import { t, msg } from "@/lib/i18n";
import { saveFile } from "@/lib/native";

interface Addr { name: string; address: string }
interface Folder { path: string; name: string; specialUse: string | null; total: number; unseen: number }
interface Row { uid: number; subject: string; date: string | null; from: Addr[]; to: Addr[]; seen: boolean; flagged: boolean; answered: boolean; size: number; attachments: boolean }
interface Msg { uid: number; folder: string; subject: string; date: string | null; messageId: string | null; references: string | string[] | null; inReplyTo: string | null; from: Addr[]; to: Addr[]; cc: Addr[]; bcc: Addr[]; replyTo: Addr[]; html: string | null; text: string; flagged: boolean; attachments: { index: number; filename: string; contentType: string; size: number }[]; smime?: Smime | null; pgp?: Pgp | null; threat?: Threat | null }
interface Smime { signed: boolean; encrypted: boolean; valid?: boolean; trusted?: boolean; signer?: string | null; problem?: string }
interface Pgp { signed: boolean; encrypted: boolean; valid?: boolean; signer?: string | null; fingerprint?: string | null; problem?: string }
interface Sec { has: boolean; sign: boolean; encrypt: boolean; missing: string[] }
interface NewFile { id: string; filename: string; contentType: string; size: number; content: string }
/** Attachments kept from a stored message (forwarding, or a saved draft), by their index in that message. */
interface Kept { from: { folder: string; uid: number }; items: { index: number; filename: string; size: number }[] }
interface Draft { to: string; cc: string; bcc: string; subject: string; text: string; html?: string; inReplyTo?: string; references?: string[]; files?: NewFile[]; kept?: Kept; draftUid?: number }

const readFile = (f: File) => new Promise<NewFile>((res, rej) => {
  const r = new FileReader();
  r.onload = () => res({ id: `${f.name}-${f.size}-${Math.random()}`, filename: f.name, contentType: f.type || "application/octet-stream", size: f.size, content: String(r.result).replace(/^data:[^,]*,/, "") });
  r.onerror = () => rej(r.error); r.readAsDataURL(f);
});

const who = (a: Addr[]) => a.map((x) => x.name || x.address).join(", ") || "(nobody)";
const full = (a: Addr[]) => a.map((x) => (x.name ? `${x.name} <${x.address}>` : x.address)).join(", ");
const when = (d: string | null, long = false) => {
  if (!d) return "";
  const t = new Date(d), now = new Date();
  if (long) return t.toLocaleString();
  return t.toDateString() === now.toDateString() ? t.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : t.toLocaleDateString([], { day: "numeric", month: "short" });
};
const size = (n: number) => (n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const ICON: Record<string, typeof Inbox> = { "\\Inbox": Inbox, "\\Sent": Send, "\\Trash": Trash2, "\\Drafts": FileText, "\\Archive": Archive };
/** Not IMAP folders: the list of scheduled messages, and the Snoozed folder shown with when each message returns. */
const SCHEDULED = "\u0000scheduled", SNOOZED = "Snoozed", HELD = "\u0000held", BACKUPS = "\u0000backups", CONFIDENTIAL = "\u0000confidential";
const ORDER = ["\\Inbox", "\\Drafts", "\\Sent", "\\Archive", "\\Junk", "\\Trash"];

export function LiveWebmail() {
  const [signedIn, setSignedIn] = useState<{ address: string; name: string } | null | undefined>(undefined);
  const [available, setAvailable] = useState<boolean | null>(null);
  useEffect(() => {
    const tab = offline.tab();
    if (tab) offline.use(tab);
    // Without a connection, a mailbox this tab kept mail for still opens, from what was kept.
    serverMeta().then((m) => setAvailable(m.webmail)).catch(() => setAvailable(!!tab && !navigator.onLine ? true : false));
    if (!store.get()) { setSignedIn(null); return; }
    wm<{ address: string; name: string }>("GET", "/me").then(setSignedIn).catch(() => { store.set(null); setSignedIn(null); });
  }, []);

  if (available === false) {
    return (
      <div className="max-w-[720px] mx-auto glass p-6 mt-6 grid gap-2">
        <h1 className="text-[26px] font-extrabold">{t("My Email")}</h1>
        <p className="muted m-0">{t("Webmail isn't switched on for this server yet. Until it is, read and send mail with a mail app: the settings are under Email Accounts → Mail app settings.")}</p>
      </div>
    );
  }
  if (signedIn === undefined || available === null) return <div className="muted p-6" role="status">{t("Loading…")}</div>;
  if (!signedIn) return <MailboxSignIn onDone={setSignedIn} />;
  return <Mailbox me={signedIn} onSignOut={async () => { await wm("POST", "/logout").catch(() => null); await offline.clear(signedIn.address); offline.use(null); store.set(null); setSignedIn(null); }} onExpired={() => { offline.use(null); store.set(null); setSignedIn(null); }} />;
}

function MailboxSignIn({ onDone }: { onDone: (m: { address: string; name: string }) => void }) {
  const { me } = useSession();
  const [address, setAddress] = useState(me?.email ?? "");
  const [password, setPassword] = useState("");
  const [err, setErr] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);
  const [forgot, setForgot] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setErr(null);
    try { const r = await wm<{ token: string; address: string; name: string }>("POST", "/login", { address, password }); store.set(r.token); onDone(r); }
    catch (x) { setErr(x as ApiError); } finally { setBusy(false); }
  };
  if (forgot) return <ForgotMailbox bare address={address} onBack={() => setForgot(false)} />;
  return (
    <div className="max-w-[460px] mx-auto glass p-6 mt-6 grid gap-4">
      <div className="flex items-center gap-3"><Mail size={22} /><h1 className="text-[24px] font-extrabold m-0">{t("Open your mailbox")}</h1></div>
      <p className="muted text-[14px] m-0">{t("Use your mailbox address and its password. That's the password you use in mail apps, not your SampMail sign-in.")}</p>
      <form className="grid gap-3" onSubmit={submit} noValidate>
        <div className="field"><label htmlFor="wm-address">{t("Mailbox address")}</label><input id="wm-address" className="input" type="email" autoComplete="username" value={address} onChange={(e) => setAddress(e.target.value)} />{err?.field("address") && <span className="text-[13px] tone-danger">{err.field("address")}</span>}</div>
        <div className="field"><label htmlFor="wm-password">{t("Mailbox password")}</label><input id="wm-password" className="input" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} /></div>
        {err && !err.fields.length && <div role="alert" className="text-[14px] tone-danger">{err.message}</div>}
        <button className="btn btn-primary justify-center" type="submit" disabled={busy || !address || !password}>{busy ? t("Opening…") : t("Open mailbox")}</button>
        <button className="btn btn-ghost justify-center" type="button" onClick={() => setForgot(true)}>{t("Forgot your password?")}</button>
      </form>
    </div>
  );
}

function Mailbox({ me, onSignOut, onExpired }: { me: { address: string; name: string }; onSignOut: () => void; onExpired: () => void }) {
  const { notify } = useStore();
  useEffect(() => { offline.use(me.address); void keep("/me", me); }, [me]);
  const [folders, setFolders] = useState<Folder[]>([]);
  const [folder, setFolder] = useState("INBOX");
  const [page, setPage] = useState(1);
  const [q, setQ] = useState(""); const [query, setQuery] = useState("");
  const [list, setList] = useState<{ total: number; pageSize: number; messages: Row[] } | null>(null);
  const [open, setOpen] = useState<Msg | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [prefs, setPrefs] = useState<MailPrefs | null>(null);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("signature");
  const [settings, setSettings] = useState(false);
  const [view, setView] = useState<"mail" | "contacts" | "calendar" | "tasks" | "notes" | "bookmarks" | "promises" | "people">("mail");
  // Kept in a ref so loaders don't re-run (and screens don't reload) whenever a toast or the parent re-renders.
  const cb = useRef({ notify, onExpired }); cb.current = { notify, onExpired };
  const failed = useCallback((e: ApiError) => { if (e.status === 401) { cb.current.notify(e.message); cb.current.onExpired(); } else setErr(e.message); }, []);
  const [meta, setMeta] = useState<ServerMeta | null>(null);
  useEffect(() => { serverMeta().then(setMeta).catch(() => null); }, []);
  // A mailto: link opened in SampMail becomes a new message (once mail settings, for the signature, are loaded).
  useEffect(() => {
    if (!prefs) return;
    const open = () => { const m = takeMailto(); if (m) setDraft({ to: m.to, cc: m.cc, bcc: m.bcc, subject: m.subject, text: m.body, html: textToHtml(m.body) + sig("new") }); };
    open(); window.addEventListener("sampmail:mailto", open);
    return () => window.removeEventListener("sampmail:mailto", open);
  }, [prefs]); // eslint-disable-line react-hooks/exhaustive-deps

  const guard = useCallback(async <T,>(p: Promise<T>): Promise<T | undefined> => {
    try { return await p; } catch (e) {
      const x = e as ApiError;
      if (x.status === 401) { cb.current.notify(x.message); cb.current.onExpired(); return undefined; }
      setErr(x.message); return undefined;
    }
  }, []);

  const loadFolders = useCallback(async () => { const f = await guard(wm<Folder[]>("GET", "/folders")); if (f) setFolders(f); }, [guard]);
  const loadList = useCallback(async () => {
    setErr(null);
    if (folder === SCHEDULED || folder === SNOOZED || folder === HELD || folder === BACKUPS || folder === CONFIDENTIAL) return;
    const r = await guard(wm("GET", `/messages?folder=${encodeURIComponent(folder)}&page=${page}${query ? `&q=${encodeURIComponent(query)}` : ""}`));
    if (r) setList(r);
  }, [guard, folder, page, query]);
  useEffect(() => { void loadFolders(); }, [loadFolders]);
  useEffect(() => { void guard(wm<MailPrefs>("GET", "/settings")).then((p) => p && setPrefs(p)); }, [guard]);
  /** The signature (as HTML), whatever kind of message. */
  const sigHtml = () => { const s = prefs?.signature; return s?.html?.trim() ? s.html : s?.text.trim() ? textToHtml(s.text.trim()) : ""; };
  /** An empty page with the signature under it, when it's switched on for this kind of message. */
  const sig = (kind: "new" | "reply") => {
    const s = prefs?.signature, html = sigHtml();
    return `<div><br></div>${html && s && (kind === "new" ? s.onNew : s.onReplies) ? `<div><br></div><div data-sm-signature="">${html}</div>` : ""}`;
  };
  const blank = (to = ""): Draft => ({ to, cc: "", bcc: "", subject: "", text: "", html: sig("new") });
  useEffect(() => { setList(null); void loadList(); }, [loadList]);

  const sorted = useMemo(() => [...folders].sort((a, b) => {
    const ia = ORDER.indexOf(a.specialUse ?? ""), ib = ORDER.indexOf(b.specialUse ?? "");
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.name.localeCompare(b.name);
  }), [folders]);
  const trashPath = folders.find((f) => f.specialUse === "\\Trash")?.path;
  const draftsPath = folders.find((f) => f.specialUse === "\\Drafts")?.path ?? "Drafts";

  const show = async (uid: number) => {
    const m = await guard(wm<Msg>("GET", `/messages/${uid}?folder=${encodeURIComponent(folder)}`));
    if (m) { setOpen(m); setList((l) => l && { ...l, messages: l.messages.map((x) => (x.uid === uid ? { ...x, seen: true } : x)) }); void loadFolders(); }
  };
  /** Opens a message from another tab (a bookmark or a promise), switching to its folder. */
  const openAt = async (f: string, uid: number) => {
    const m = await guard(wm<Msg>("GET", `/messages/${uid}?folder=${encodeURIComponent(f)}`));
    if (m) { setView("mail"); setSettings(false); setPage(1); setQuery(""); setQ(""); setFolder(f); setOpen(m); }
  };
  const bookmark = async (m: Msg) => { if (await guard(wm("POST", "/bookmarks", { kind: "message", folder: m.folder, uid: m.uid }))) notify("Bookmarked. Find it under Bookmarks."); };
  const flag = async (m: Row | Msg, b: { seen?: boolean; flagged?: boolean }) => {
    if (await guard(wm("POST", `/messages/${m.uid}/flags`, { folder, ...b }))) {
      setList((l) => l && { ...l, messages: l.messages.map((x) => (x.uid === m.uid ? { ...x, ...b } : x)) });
      if (open?.uid === m.uid && b.flagged !== undefined) setOpen({ ...open, flagged: b.flagged });
      if (b.seen === false && open?.uid === m.uid) setOpen(null);
      void loadFolders();
    }
  };
  const snooze = async (m: Msg, until: string) => {
    const r = await guard(wm("POST", `/messages/${m.uid}/snooze`, { folder, until }));
    if (r) { notify(t("Snoozed until {when}.", { when: fmt(until) })); setOpen(null); void loadList(); void loadFolders(); }
    return !!r;
  };
  const remove = async (uid: number) => {
    const r = await guard(wm<{ deleted?: boolean }>("POST", `/messages/${uid}/move`, { folder, to: "trash" }));
    if (r) { notify(r.deleted ? t("Deleted for good.") : t("Moved to Trash.")); setOpen(null); void loadList(); void loadFolders(); }
  };
  const download = async (m: Msg, a: Msg["attachments"][number]) => {
    const blob = await guard(wm<Blob>("GET", `/messages/${m.uid}/attachments/${a.index}?folder=${encodeURIComponent(m.folder)}`, undefined, true));
    if (!blob) return;
    await saveFile(blob, a.filename);
  };
  // Replies and forwards keep the original underneath, formatted, with its From / Sent / To / Subject (pictures load only once sent).
  const quote = (m: Msg) => quoteBlock(m, when(m.date, true), { parkRemote: true });
  const refs = (m: Msg) => [...(Array.isArray(m.references) ? m.references : m.references ? [m.references] : []), ...(m.messageId ? [m.messageId] : [])];
  const reply = (m: Msg, all: boolean) => {
    const to = (m.replyTo.length ? m.replyTo : m.from).map((x) => x.address);
    const cc = all ? [...m.to, ...m.cc].map((x) => x.address).filter((x) => x.toLowerCase() !== me.address && !to.includes(x)) : [];
    setDraft({ to: to.join(", "), cc: cc.join(", "), bcc: "", subject: /^re:/i.test(m.subject) ? m.subject : `Re: ${m.subject}`, text: "", html: sig("reply") + quote(m), inReplyTo: m.messageId ?? undefined, references: refs(m) });
  };
  const forward = (m: Msg) => setDraft({ to: "", cc: "", bcc: "", subject: /^fwd?:/i.test(m.subject) ? m.subject : `Fwd: ${m.subject}`, text: "", html: sig("reply") + quote(m),
    kept: m.attachments.length ? { from: { folder: m.folder, uid: m.uid }, items: m.attachments.map((a) => ({ index: a.index, filename: a.filename, size: a.size })) } : undefined });
  const editDraft = (m: Msg) => setDraft({ to: m.to.map((x) => x.address).join(", "), cc: m.cc.map((x) => x.address).join(", "), bcc: m.bcc.map((x) => x.address).join(", "), subject: m.subject, text: m.text, html: m.html ? cleanHtml(m.html, { parkRemote: true }) : textToHtml(m.text),
    inReplyTo: m.inReplyTo ?? undefined, references: Array.isArray(m.references) ? m.references : m.references ? [m.references] : undefined, draftUid: m.uid,
    kept: m.attachments.length ? { from: { folder: m.folder, uid: m.uid }, items: m.attachments.map((a) => ({ index: a.index, filename: a.filename, size: a.size })) } : undefined });

  const pages = list ? Math.max(1, Math.ceil(list.total / (list.pageSize || 50))) : 1;
  return (
    <div className="max-w-[1400px] mx-auto">
      <div className="flex items-center gap-3 flex-wrap">
        <h1 className="text-[28px] font-extrabold flex-1 basis-full sm:basis-auto m-0">{t("My Email")}{" "}<span className="text-[14px] muted font-normal break-all">{me.address}</span></h1>
        <button className="btn btn-primary" onClick={() => setDraft(blank())}><PenSquare size={16} /> {t("Write")}</button>
        <button className="btn" onClick={() => { void loadFolders(); void loadList(); }} aria-label={t("Check for new mail")}><RefreshCw size={16} /></button>
        <button className="btn" onClick={() => { setSettingsTab("signature"); setSettings(!settings); }} aria-pressed={settings} disabled={!prefs}><SettingsIcon size={16} /> {t("Mail settings")}</button>
        <button className="btn" onClick={onSignOut}><LogOut size={16} /> {t("Close mailbox")}</button>
      </div>
      <div role="tablist" aria-label={t("My Email")} className="flex gap-1 mt-3 flex-wrap">
        {([["mail", "Mail"], ["contacts", "Contacts"], ["calendar", "Calendar"], ["tasks", "Tasks"], ["notes", "Notes"], ["bookmarks", "Bookmarks"], ["promises", "Promises"], ["people", "People"]] as const).map(([k, l]) => (
          <button key={k} role="tab" aria-selected={view === k} className={`btn btn-sm ${view === k ? "btn-primary" : ""}`} onClick={() => { setView(k); setErr(null); }}>{l}</button>))}
      </div>
      {err && <div role="alert" className="glass p-3 mt-3 tone-danger text-[14px]">{err}</div>}
      {view === "contacts" && <ContactsView me={me.address} onFail={failed} onWrite={(to) => setDraft(blank(to))} />}
      {view === "calendar" && <CalendarView me={me.address} onFail={failed} />}
      {view === "tasks" && <TasksView me={me.address} onFail={failed} />}
      {view === "notes" && <NotesView onFail={failed} />}
      {view === "bookmarks" && <BookmarksView onFail={failed} onOpen={openAt} />}
      {view === "promises" && <PromisesView onFail={failed} onOpen={openAt} />}
      {view === "people" && <PeopleView onFail={failed} onWrite={(to) => setDraft(blank(to))} />}
      {view === "mail" && <>
      {prefs?.vacation.enabled && !settings && <div className="glass p-3 mt-3 text-[14px] flex items-center gap-2 flex-wrap"><span className="flex-1">{t("Automatic reply is on")}{prefs.vacation.end ? ` until ${new Date(prefs.vacation.end + "T00:00").toLocaleDateString()}` : ""}.</span><button className="btn btn-sm" onClick={() => setSettings(true)}>{t("Change")}</button></div>}
      {!settings && prefs && <RecoveryNudge address={me.address} onAdd={() => { setSettingsTab("recovery"); setSettings(true); }} />}
      {settings && prefs ? <MailSettings initialTab={settingsTab} address={me.address} name={me.name} prefs={prefs} folders={folders.map((f) => f.path)} onChange={setPrefs} onClose={() => { setSettings(false); void loadFolders(); void loadList(); }} onExpired={onExpired} /> : (

      <div className="grid lg:grid-cols-[220px_minmax(300px,420px)_1fr] gap-3 mt-4">
        <nav className={`glass p-2 content-start grid gap-1 ${open ? "hidden lg:grid" : ""}`} aria-label={t("Folders")}>
          {sorted.map((f) => { const I = ICON[f.specialUse ?? ""] ?? Mail; return (
            <button key={f.path} className="flex items-center gap-2 px-3 py-2 rounded-[12px] text-left cursor-pointer" style={{ background: folder === f.path ? "var(--surface)" : undefined }} aria-current={folder === f.path} onClick={() => { setFolder(f.path); setPage(1); setOpen(null); setQuery(""); setQ(""); }}>
              <I size={16} aria-hidden="true" /><span className="flex-1">{f.path === "INBOX" ? t("Inbox") : f.name}</span>{f.unseen > 0 && <span className="chip tone-info">{f.unseen}</span>}
            </button>); })}
          {meta?.webmailSchedule && <button className="flex items-center gap-2 px-3 py-2 rounded-[12px] text-left cursor-pointer" style={{ background: folder === SCHEDULED ? "var(--surface)" : undefined }} aria-current={folder === SCHEDULED} onClick={() => { setFolder(SCHEDULED); setOpen(null); }}>
            <Clock size={16} aria-hidden="true" /><span className="flex-1">{t("Scheduled")}</span></button>}
          <button className="flex items-center gap-2 px-3 py-2 rounded-[12px] text-left cursor-pointer" style={{ background: folder === HELD ? "var(--surface)" : undefined }} aria-current={folder === HELD} onClick={() => { setFolder(HELD); setOpen(null); }}>
            <ShieldAlert size={16} aria-hidden="true" /><span className="flex-1">{t("Held for safety")}</span></button>
          <button className="flex items-center gap-2 px-3 py-2 rounded-[12px] text-left cursor-pointer" style={{ background: folder === BACKUPS ? "var(--surface)" : undefined }} aria-current={folder === BACKUPS} onClick={() => { setFolder(BACKUPS); setOpen(null); }}>
            <Archive size={16} aria-hidden="true" /><span className="flex-1">{t("Backups")}</span></button>
          <button className="flex items-center gap-2 px-3 py-2 rounded-[12px] text-left cursor-pointer" style={{ background: folder === CONFIDENTIAL ? "var(--surface)" : undefined }} aria-current={folder === CONFIDENTIAL} onClick={() => { setFolder(CONFIDENTIAL); setOpen(null); }}>
            <Lock size={16} aria-hidden="true" /><span className="flex-1">{t("Confidential")}</span></button>
        </nav>

        <section className={`glass p-2 content-start grid gap-2 min-w-0 ${open ? "hidden lg:grid" : ""}`} aria-label={t("Messages")}>
          {folder === SCHEDULED ? <ScheduledList onEdit={async (uid) => {
            notify(t("Not scheduled any more. It's in Drafts.")); setFolder(draftsPath); void loadFolders();
            const m = uid ? await guard(wm<Msg>("GET", `/messages/${uid}?folder=${encodeURIComponent(draftsPath)}`)) : undefined;
            if (m) editDraft(m);
          }} onError={(e) => setErr(e.message)} />
          : folder === HELD ? <HeldList onError={(e) => setErr(e.message)} />
          : folder === CONFIDENTIAL ? <ConfidentialList onError={(e) => setErr(e.message)} />
          : folder === BACKUPS ? <BackupList onError={(e) => setErr(e.message)} onRestored={() => { notify(t("Restoring. Your mail will appear in a new folder.")); setTimeout(() => void loadFolders(), 5000); }} />
          : folder === SNOOZED ? <SnoozedList onReturned={() => { notify(t("Returned to the inbox.")); void loadFolders(); }} onError={(e) => setErr(e.message)} /> : <>
          <form role="search" className="flex gap-1" onSubmit={(e) => { e.preventDefault(); setPage(1); setQuery(q.trim()); }}>
            <label htmlFor="wm-q" className="sr-only">{t("Search this folder")}</label>
            <input id="wm-q" className="input flex-1" placeholder={t("Search this folder")} value={q} onChange={(e) => setQ(e.target.value)} />
            <button className="btn btn-sm" type="submit" aria-label={t("Search")}><Search size={14} /></button>
            {query && <button className="btn btn-sm" type="button" onClick={() => { setQ(""); setQuery(""); }} aria-label={t("Clear search")}><X size={14} /></button>}
          </form>
          {list === null ? <span className="muted p-3" role="status">{t("Loading…")}</span> : list.messages.length === 0 ? <span className="muted p-3">{query ? t("Nothing matches.") : t("No messages here.")}</span> : (
            <ul className="list-none m-0 p-0 grid">
              {list.messages.map((m) => (
                <li key={m.uid}>
                  <button className="w-full text-left px-3 py-2 rounded-[12px] grid gap-0.5 cursor-pointer border-b border-[var(--border)]" style={{ background: open?.uid === m.uid ? "var(--surface)" : undefined }} onClick={() => show(m.uid)} aria-label={`${m.seen ? "" : "Unread. "}${who(m.from)}: ${m.subject}`}>
                    <span className="flex items-center gap-2"><span className={`flex-1 truncate ${m.seen ? "" : "font-bold"}`}>{folder.toLowerCase().includes("sent") ? `To ${who(m.to)}` : who(m.from)}</span>
                      {m.attachments && <Paperclip size={12} aria-label={t("Has attachments")} />}{m.flagged && <Flag size={12} className="tone-warn" aria-label={t("Flagged")} />}{m.answered && <Reply size={12} aria-label={t("Replied")} />}
                      <span className="text-[12px] muted whitespace-nowrap">{when(m.date)}</span></span>
                    <span className={`truncate text-[14px] ${m.seen ? "muted" : ""}`}>{m.subject || t("(no subject)")}</span>
                  </button>
                </li>))}
            </ul>)}
          {list && pages > 1 && (
            <div className="flex items-center gap-2 justify-between text-[13px] px-2">
              <button className="btn btn-sm" disabled={page <= 1} onClick={() => setPage(page - 1)}>{t("Newer")}</button>
              <span className="muted">{t("Page {page} of {pages}", { page, pages })}</span>
              <button className="btn btn-sm" disabled={page >= pages} onClick={() => setPage(page + 1)}>{t("Older")}</button>
            </div>)}
          </>}
        </section>

        <section className={`glass p-4 min-w-0 content-start grid gap-3 ${open ? "" : "hidden lg:grid"}`} aria-label={t("Message")}>
          {!open ? <span className="muted">{t("Choose a message to read it.")}</span> : <Reader m={open} onBack={() => setOpen(null)} onReply={() => reply(open, false)} onReplyAll={() => reply(open, true)} onForward={() => forward(open)}
            onFlag={() => flag(open, { flagged: !open.flagged })} onUnread={() => flag(open, { seen: false })} onDelete={() => remove(open.uid)} onDownload={(a) => download(open, a)} inTrash={folder === trashPath} onEditDraft={folder === draftsPath ? () => editDraft(open) : undefined}
            onSnooze={meta?.webmailSnooze && folder !== draftsPath && folder !== SNOOZED ? (iso) => snooze(open, iso) : undefined}
            onBookmark={() => void bookmark(open)} onFail={failed} onTaskSaved={() => notify("Added to Tasks.")} />}
        </section>
      </div>)}
      </>}

      {draft && <Compose draft={draft} from={me} signature={sigHtml()} onClose={() => setDraft(null)} onExpired={onExpired} canSchedule={!!meta?.webmailSchedule}
        onScheduled={(iso) => { const wasDraft = !!draft.draftUid; setDraft(null); notify(t("Scheduled for {when}.", { when: fmt(iso) })); if (wasDraft) { setOpen(null); void loadList(); void loadFolders(); } }}
        onSent={(saved) => { const wasDraft = !!draft.draftUid; setDraft(null); notify(saved ? "Sent." : "Sent, but a copy couldn't be saved in Sent."); void loadFolders(); if (open || wasDraft) { if (wasDraft && folder === draftsPath) setOpen(null); void loadList(); } }}
        onSaved={() => { notify(t("Draft saved.")); void loadFolders(); if (folder === draftsPath) { setOpen(null); void loadList(); } }} />}
    </div>
  );
}

function Reader({ m, onBack, onReply, onReplyAll, onForward, onFlag, onUnread, onDelete, onDownload, inTrash, onEditDraft, onSnooze, onBookmark, onFail, onTaskSaved }: { m: Msg; onBack: () => void; onReply: () => void; onReplyAll: () => void; onForward: () => void; onFlag: () => void; onUnread: () => void; onDelete: () => void; onDownload: (a: Msg["attachments"][number]) => void; inTrash: boolean; onEditDraft?: () => void; onSnooze?: (iso: string) => Promise<boolean>; onBookmark: () => void; onFail: (e: ApiError) => void; onTaskSaved: () => void }) {
  const [images, setImages] = useState(false);
  const [tasking, setTasking] = useState(false);
  useEffect(() => setTasking(false), [m.uid]);
  const [snoozing, setSnoozing] = useState(false);
  useEffect(() => setSnoozing(false), [m.uid]);
  useEffect(() => setImages(false), [m.uid]);
  const remote = hasRemoteImages(m.html);
  // No scripts, no same-origin access, no network except images the reader allows.
  const doc = m.html ? mailDoc(m.html, images) : null;
  return (
    <>
      <div className="flex items-center gap-1 flex-wrap">
        <button className="btn btn-sm lg:hidden" onClick={onBack}><ArrowLeft size={14} /> {t("Back")}</button>
        {onEditDraft ? <button className="btn btn-sm btn-primary" onClick={onEditDraft}><Pencil size={14} /> {t("Edit draft")}</button> : <>
          <button className="btn btn-sm" onClick={onReply}><Reply size={14} /> {t("Reply")}</button>
          <button className="btn btn-sm" onClick={onReplyAll}><ReplyAll size={14} /> {t("Reply all")}</button>
          <button className="btn btn-sm" onClick={onForward}><Forward size={14} /> {t("Forward")}</button>
        </>}
        <span className="flex-1" />
        {!onEditDraft && <>
          <button className="btn btn-sm" onClick={onFlag} aria-pressed={m.flagged}><Flag size={14} /> {m.flagged ? t("Unflag") : t("Flag")}</button>
          <button className="btn btn-sm" onClick={onUnread}><MailOpen size={14} /> {t("Mark unread")}</button>
          {onSnooze && <button className="btn btn-sm" onClick={() => setSnoozing(!snoozing)} aria-expanded={snoozing}><AlarmClock size={14} /> {t("Snooze")}</button>}
          <button className="btn btn-sm" onClick={onBookmark}><Bookmark size={14} /> {t("Bookmark")}</button>
          <button className="btn btn-sm" onClick={() => setTasking(!tasking)} aria-expanded={tasking}><ListTodo size={14} /> {t("Make task")}</button>
        </>}
        <button className="btn btn-sm" onClick={onDelete}><Trash2 size={14} /> {inTrash ? t("Delete for good") : t("Delete")}</button>
      </div>
      {snoozing && onSnooze && <WhenPicker title={t("Snooze until")} onClose={() => setSnoozing(false)} onPick={(iso) => void onSnooze(iso)} />}
      {tasking && <TaskFromMail folder={m.folder} uid={m.uid} onFail={onFail} onClose={() => setTasking(false)} onDone={() => { setTasking(false); onTaskSaved(); }} />}
      <div><h2 className="text-[20px] font-bold break-words m-0">{m.subject || t("(no subject)")}</h2>
        <div className="text-[13px] mt-1 grid gap-0.5">
          <span><span className="muted">{t("From")}{" "}</span>{full(m.from)}</span>
          <span><span className="muted">{t("To")}{" "}</span>{full(m.to)}</span>
          {m.cc.length > 0 && <span><span className="muted">{t("Cc")}{" "}</span>{full(m.cc)}</span>}
          {m.bcc.length > 0 && <span><span className="muted">{t("Bcc")}{" "}</span>{full(m.bcc)}</span>}
          <span className="muted">{when(m.date, true)}</span>
          {m.smime && <SmimeBadge s={m.smime} />}
          {m.pgp && <PgpBadge s={m.pgp} />}
        </div></div>
      {m.threat && <ThreatBanner t={m.threat} />}
      {m.attachments.length > 0 && (
        <div className="flex gap-2 flex-wrap">{m.attachments.map((a) => (
          <button key={a.index} className="chip cursor-pointer" onClick={() => onDownload(a)} aria-label={`Download ${a.filename}`}><Paperclip size={12} /> {a.filename} · {size(a.size)}</button>))}</div>)}
      {remote && !images && <div className="text-[13px] flex items-center gap-2 flex-wrap"><span className="flex items-start gap-2 flex-1 min-w-[220px]"><ImageIcon size={14} className="shrink-0 mt-0.5" aria-hidden="true" /> {t("Pictures from the internet are hidden, so the sender can't tell you opened this.")}</span> <button className="btn btn-sm" onClick={() => setImages(true)}>{t("Show pictures")}</button></div>}
      {doc
        ? <iframe key={`${m.uid}-${images}`} title={t("Message")} sandbox="allow-popups allow-popups-to-escape-sandbox" srcDoc={doc} className="w-full rounded-[12px] bg-white" style={{ height: "60vh", border: "1px solid var(--border)" }} />
        : <pre className="whitespace-pre-wrap text-[15px] m-0 font-sans">{m.text}</pre>}
    </>
  );
}

function Compose({ draft, from, signature, onClose, onSent, onSaved, onExpired, onScheduled, canSchedule }: { draft: Draft; from: { address: string; name: string }; signature: string; onClose: () => void; onSent: (savedToSent: boolean) => void; onSaved: () => void; onExpired: () => void; onScheduled: (iso: string) => void; canSchedule: boolean }) {
  const [later, setLater] = useState(false);
  const [d, setD] = useState<Draft>(() => ({ ...draft, html: draft.html ?? textToHtml(draft.text) }));
  const setHtml = useCallback((html: string) => setD((x) => ({ ...x, html })), []);
  const [sugs, setSugs] = useState<{ name: string; address: string; source: string }[]>([]);
  const lastToken = (v: string) => v.split(/[,;]/).pop()!.trim();
  useEffect(() => {
    const t = lastToken(d.to);
    if (t.length < 1 || t.includes("@") && /\.[a-z]{2,}$/i.test(t)) { setSugs([]); return; }
    const h = setTimeout(() => { wm<{ name: string; address: string; source: string }[]>("GET", `/contacts/suggest?q=${encodeURIComponent(t)}`).then(setSugs).catch(() => setSugs([])); }, 200);
    return () => clearTimeout(h);
  }, [d.to]); // eslint-disable-line react-hooks/exhaustive-deps
  const pickSug = (a: string) => { const parts = d.to.split(/[,;]/); parts[parts.length - 1] = ` ${a}`; setD({ ...d, to: `${parts.join(",").trim()}, ` }); setSugs([]); };
  const [showCc, setShowCc] = useState(!!(draft.cc || draft.bcc));
  const [err, setErr] = useState<ApiError | null>(null);
  const [fileErr, setFileErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<"send" | "save" | null>(null);
  const [limit, setLimit] = useState<number | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  useEffect(() => { serverMeta().then((m) => setLimit(m.webmailAttachmentLimit)).catch(() => null); }, []);
  const files = d.files ?? [];
  const kept = d.kept?.items ?? [];
  const total = files.reduce((n, f) => n + f.size, 0) + kept.reduce((n, f) => n + f.size, 0);
  const split = (s: string) => s.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean);
  // Signing and encrypting: with S/MIME (a certificate) or PGP (a key), whichever the person has; both → they choose.
  const [secs, setSecs] = useState<Record<"smime" | "pgp", Sec>>({ smime: { has: false, sign: false, encrypt: false, missing: [] }, pgp: { has: false, sign: false, encrypt: false, missing: [] } });
  const [kind, setKind] = useState<"smime" | "pgp">("smime");
  useEffect(() => {
    void Promise.all([
      wm<{ certificate: unknown; signByDefault: boolean; encryptByDefault: boolean }>("GET", "/smime").then((r) => ({ has: !!r.certificate, sign: !!r.certificate && r.signByDefault, encrypt: !!r.certificate && r.encryptByDefault, missing: [] })).catch(() => null),
      wm<{ key: unknown; signByDefault: boolean; encryptByDefault: boolean }>("GET", "/pgp").then((r) => ({ has: !!r.key, sign: !!r.key && r.signByDefault, encrypt: !!r.key && r.encryptByDefault, missing: [] })).catch(() => null),
    ]).then(([s, g]) => {
      setSecs((x) => ({ smime: s ?? x.smime, pgp: g ?? x.pgp }));
      if (g?.has && (!s?.has || ((g.sign || g.encrypt) && !(s.sign || s.encrypt)))) setKind("pgp");
    });
  }, []);
  const sm = secs[kind];
  const setSm = (v: Sec) => setSecs((x) => ({ ...x, [kind]: v }));
  const rcpts = [d.to, d.cc, d.bcc].join(",");
  useEffect(() => {
    if (!sm.has || !sm.encrypt) return;
    const all = rcpts.split(/[\s,;]+/).map((x) => x.trim().toLowerCase()).filter((x) => x.includes("@"));
    const put = (missing: string[]) => setSecs((x) => ({ ...x, [kind]: { ...x[kind], missing } }));
    if (!all.length) { put([]); return; }
    const h = setTimeout(() => { wm<{ missing: string[] }>("GET", `/${kind}/peers?addresses=${encodeURIComponent(all.join(","))}`).then((r) => put(r.missing)).catch(() => null); }, 300);
    return () => clearTimeout(h);
  }, [rcpts, sm.has, sm.encrypt, kind]);
  const payload = () => ({
    [kind]: sm.has && (sm.sign || sm.encrypt) ? { sign: sm.sign, encrypt: sm.encrypt } : undefined,
    to: split(d.to), cc: split(d.cc), bcc: split(d.bcc), subject: d.subject,
    // HTML in the default font; the server makes the plain-text part from it.
    ...(isBlank(d.html ?? "") ? { text: "" } : { text: "", html: withDefaultFont(htmlForSending(d.html ?? "")) }), inReplyTo: d.inReplyTo, references: d.references,
    attachments: files.map((f) => ({ filename: f.filename, contentType: f.contentType, content: f.content })),
    include: d.kept && kept.length ? { folder: d.kept.from.folder, uid: d.kept.from.uid, indexes: kept.map((k) => k.index) } : undefined,
    draftUid: d.draftUid,
  });
  const [conf, setConf] = useState({ on: false, days: 7, verify: "email_code" as "email_code" | "passcode" | "link", passcode: "", allowReply: true, allowDownload: true });
  const fail = (x: unknown) => { const a = x as ApiError; if (a.status === 401) onExpired(); else setErr(a); };
  const send = async (e: FormEvent) => {
    e.preventDefault(); setBusy("send"); setErr(null);
    try {
      if (conf.on) {
        const p = payload();
        const r = await wm<{ savedToSent: boolean }>("POST", "/confidential", { to: p.to, cc: [...p.cc, ...p.bcc], subject: p.subject, text: htmlToPlain(d.html ?? ""), attachments: p.attachments, expiresDays: conf.days, verify: conf.verify, passcode: conf.verify === "passcode" ? conf.passcode : undefined, allowReply: conf.allowReply, allowDownload: conf.allowDownload });
        onSent(r.savedToSent); return;
      }
      const r = await wm<{ savedToSent: boolean }>("POST", "/send", payload()); onSent(r.savedToSent);
    }
    catch (x) { fail(x); } finally { setBusy(null); }
  };
  const schedule = async (sendAt: string) => {
    setBusy("send"); setErr(null);
    try { await wm("POST", "/schedule", { ...payload(), sendAt }); onScheduled(sendAt); }
    catch (x) { fail(x); setLater(false); } finally { setBusy(null); }
  };
  const save = async () => {
    setBusy("save"); setErr(null);
    try {
      const r = await wm<{ folder: string; uid: number | null }>("POST", "/drafts", payload());
      // The saved draft now holds every attachment: the new files first, then the kept ones.
      if (r.uid) setD({ ...d, draftUid: r.uid, files: [], kept: { from: { folder: r.folder, uid: r.uid }, items: [...files, ...kept].map((x, i) => ({ index: i, filename: x.filename, size: x.size })) } });
      onSaved();
    } catch (x) { fail(x); } finally { setBusy(null); }
  };
  const addFiles = async (list: FileList | null) => {
    setFileErr(null);
    if (!list?.length) return;
    const picked = Array.from(list);
    const extra = picked.reduce((n, f) => n + f.size, 0);
    if (limit && total + extra > limit) { setFileErr(t("That would make {size}; the limit is {limit} per message.", { size: size(total + extra), limit: size(limit) })); return; }
    if (files.length + kept.length + picked.length > 20) { setFileErr(t("At most 20 files per message.")); return; }
    try { const read = await Promise.all(picked.map(readFile)); setD((x) => ({ ...x, files: [...(x.files ?? []), ...read] })); }
    catch { setFileErr(t("Couldn't read that file.")); }
    if (fileInput.current) fileInput.current.value = "";
  };
  const fieldErr = (k: string) => err?.fields.find((f) => f.field === k || f.field.startsWith(`${k}.`))?.problem;
  return (
    <div className="fixed inset-0 z-50 grid place-items-end sm:place-items-center p-0 sm:p-4" style={{ background: "rgba(8,12,24,.55)" }} role="dialog" aria-modal="true" aria-label={t("Write a message")}>
      <form onSubmit={send} className="glass glass-panel w-full sm:max-w-[920px] p-4 grid gap-2 max-h-[100dvh] overflow-auto" noValidate>
        <div className="flex items-center"><b className="flex-1">{d.draftUid ? t("Draft") : d.inReplyTo ? t("Reply") : t("New message")}</b><button type="button" className="icon-btn" aria-label={t("Close without sending")} onClick={onClose}><X size={16} /></button></div>
        <span className="text-[13px] muted">{t("From")} {from.name} &lt;{from.address}&gt;</span>
        <div className="field"><label htmlFor="c-to">{t("To")}</label><input id="c-to" className="input" value={d.to} onChange={(e) => setD({ ...d, to: e.target.value })} placeholder={t("name@example.com, …")} autoFocus={!d.to} autoComplete="off" role="combobox" aria-expanded={sugs.length > 0} aria-controls="c-to-sugs" />
          {sugs.length > 0 && <ul id="c-to-sugs" role="listbox" aria-label={t("Suggestions")} className="list-none m-0 p-1 glass grid">{sugs.map((x) => <li key={x.address} role="option" aria-selected={false}><button type="button" className="w-full text-left px-2 py-1 rounded-[8px] cursor-pointer text-[14px]" onClick={() => pickSug(x.address)}>{x.name ? <><b>{x.name}</b> <span className="muted">{x.address}</span></> : x.address}{x.source === "organisation" && <span className="chip text-[11px] ml-2">{t("Colleague")}</span>}</button></li>)}</ul>}{fieldErr("to") && <span className="text-[13px] tone-danger">{fieldErr("to")}</span>}</div>
        {!showCc ? <button type="button" className="btn btn-sm justify-self-start" onClick={() => setShowCc(true)}>{t("Add Cc or Bcc")}</button> : (
          <div className="grid sm:grid-cols-2 gap-2">
            <div className="field"><label htmlFor="c-cc">{t("Cc")}</label><input id="c-cc" className="input" value={d.cc} onChange={(e) => setD({ ...d, cc: e.target.value })} />{fieldErr("cc") && <span className="text-[13px] tone-danger">{fieldErr("cc")}</span>}</div>
            <div className="field"><label htmlFor="c-bcc">{t("Bcc")}</label><input id="c-bcc" className="input" value={d.bcc} onChange={(e) => setD({ ...d, bcc: e.target.value })} />{fieldErr("bcc") && <span className="text-[13px] tone-danger">{fieldErr("bcc")}</span>}</div>
          </div>)}
        <div className="field"><label htmlFor="c-subject">{t("Subject")}</label><input id="c-subject" className="input" value={d.subject} onChange={(e) => setD({ ...d, subject: e.target.value })} /></div>
        <div className="field"><label htmlFor="c-body" onClick={() => document.getElementById("c-body")?.focus()}>{t("Message")}</label><HtmlEditor id="c-body" label={t("Message")} value={d.html ?? ""} onChange={setHtml} autoFocus={!!d.to} signature={signature || null} /></div>
        <div className="grid gap-2">
          <div className="flex items-center gap-2 flex-wrap">
            <input ref={fileInput} id="c-files" type="file" multiple className="sr-only" onChange={(e) => void addFiles(e.target.files)} />
            <label htmlFor="c-files" className="btn btn-sm cursor-pointer"><Paperclip size={14} /> {t("Attach files")}</label>
            <span className="text-[12px] faint">{total ? `${size(total)}${limit ? ` of ${size(limit)}` : ""}` : limit ? t("Attachments up to {size}.", { size: size(limit) }) : ""}</span>
          </div>
          {(files.length > 0 || kept.length > 0) && (
            <ul className="list-none m-0 p-0 flex gap-2 flex-wrap" aria-label={t("Attachments")}>
              {kept.map((k) => <li key={`k${k.index}`} className="chip"><Paperclip size={12} /> {k.filename} · {size(k.size)}<button type="button" className="ml-1 cursor-pointer" aria-label={`Remove ${k.filename}`} onClick={() => setD({ ...d, kept: { ...d.kept!, items: kept.filter((x) => x !== k) } })}><X size={12} /></button></li>)}
              {files.map((f) => <li key={f.id} className="chip"><Paperclip size={12} /> {f.filename} · {size(f.size)}<button type="button" className="ml-1 cursor-pointer" aria-label={`Remove ${f.filename}`} onClick={() => setD({ ...d, files: files.filter((x) => x !== f) })}><X size={12} /></button></li>)}
            </ul>)}
          {fileErr && <span role="alert" className="text-[13px] tone-danger">{fileErr}</span>}
        </div>
        <div className="grid gap-2 p-3 rounded-[12px]" style={{ background: conf.on ? "rgba(135,92,255,0.12)" : "var(--surface)" }} role="group" aria-label={t("Confidential")}>
          <label className="flex items-center gap-2 cursor-pointer text-[14px]"><input type="checkbox" checked={conf.on} onChange={(e) => setConf({ ...conf, on: e.target.checked })} /> <Lock size={14} style={{ color: "#875CFF" }} /> <b>{t("Send confidentially")}</b></label>
          {conf.on && <>
            <span className="text-[13px] muted">{t("The message stays on SampMail, encrypted. Recipients get a link, prove it's them, and read it in the browser. You can see who opened it and withdraw it.")}</span>
            <div className="grid sm:grid-cols-3 gap-2">
              <div className="field"><label htmlFor="cf-days">{t("Can be opened for")}</label><select id="cf-days" className="input" value={conf.days} onChange={(e) => setConf({ ...conf, days: Number(e.target.value) })}>{[1, 3, 7, 14, 30, 90].map((n) => <option key={n} value={n}>{t("{n} days", { n: String(n) })}</option>)}</select></div>
              <div className="field"><label htmlFor="cf-verify">{t("Recipients prove it's them with")}</label><select id="cf-verify" className="input" value={conf.verify} onChange={(e) => setConf({ ...conf, verify: e.target.value as typeof conf.verify })}><option value="email_code">{t("A code emailed to them")}</option><option value="passcode">{t("A passcode I give them")}</option><option value="link">{t("Just the link")}</option></select></div>
              {conf.verify === "passcode" && <div className="field"><label htmlFor="cf-pass">{t("Passcode")}</label><input id="cf-pass" className="input" value={conf.passcode} onChange={(e) => setConf({ ...conf, passcode: e.target.value })} autoComplete="off" />{fieldErr("passcode") && <span className="text-[13px] tone-danger">{fieldErr("passcode")}</span>}</div>}
            </div>
            <div className="flex gap-4 flex-wrap text-[14px]">
              <label className="flex items-center gap-2 cursor-pointer"><input type="checkbox" checked={conf.allowReply} onChange={(e) => setConf({ ...conf, allowReply: e.target.checked })} /> {t("Allow replies")}</label>
              <label className="flex items-center gap-2 cursor-pointer"><input type="checkbox" checked={conf.allowDownload} onChange={(e) => setConf({ ...conf, allowDownload: e.target.checked })} /> {t("Allow downloads")}</label>
            </div>
            {kept.length > 0 && <span className="text-[13px] tone-warn">{t("Forwarded files can't be sent confidentially. Remove them or attach them again.")}</span>}
          </>}
        </div>
        {!conf.on && (secs.smime.has || secs.pgp.has) && <div className="flex gap-4 flex-wrap items-center text-[14px]" role="group" aria-label={t("Signing and encryption")}>
          {secs.smime.has && secs.pgp.has
            ? <select className="input w-auto h-9 py-0" aria-label={t("Protect with")} value={kind} onChange={(e) => setKind(e.target.value as "smime" | "pgp")}><option value="smime">S/MIME</option><option value="pgp">PGP</option></select>
            : <span className="chip">{kind === "pgp" ? "PGP" : "S/MIME"}</span>}
          <label className="flex items-center gap-2 cursor-pointer"><input type="checkbox" checked={sm.sign} onChange={(e) => setSm({ ...sm, sign: e.target.checked })} /> <ShieldCheck size={14} style={{ color: "#00CFA6" }} /> {t("Sign")}</label>
          <label className="flex items-center gap-2 cursor-pointer"><input type="checkbox" checked={sm.encrypt} onChange={(e) => setSm({ ...sm, encrypt: e.target.checked })} /> <Lock size={14} style={{ color: "#875CFF" }} /> {t("Encrypt")}</label>
          {sm.encrypt && sm.missing.length > 0 && <span className="text-[13px] tone-warn">{kind === "pgp"
            ? t("No public key yet for {people}: add their key in Mail settings → PGP, or ask them to write to you from a mail app that uses Autocrypt.", { people: sm.missing.join(", ") })
            : t("No certificate yet for {people}: they need to send you a signed message first.", { people: sm.missing.join(", ") })}</span>}
        </div>}
        {err && !err.fields.length && <div role="alert" className="text-[14px] tone-danger">{err.message}</div>}
        <div className="flex gap-2 flex-wrap"><button className="btn btn-primary" type="submit" disabled={!!busy || (!conf.on && sm.encrypt && sm.missing.length > 0) || (conf.on && kept.length > 0)}>{conf.on ? <Lock size={14} /> : <Send size={14} />} {busy === "send" ? t("Sending…") : conf.on ? t("Send confidentially") : t("Send")}</button>
          {canSchedule && !conf.on && !(sm.sign || sm.encrypt) && <button type="button" className="btn" onClick={() => setLater(!later)} disabled={!!busy} aria-expanded={later}><Clock size={14} /> {t("Send later")}</button>}
          <button type="button" className="btn" onClick={() => void save()} disabled={!!busy}><Save size={14} /> {busy === "save" ? t("Saving…") : t("Save draft")}</button>
          <button type="button" className="btn" onClick={onClose}>{d.draftUid ? t("Close") : t("Discard")}</button></div>
        {later && <WhenPicker title={t("Send at")} laterToday onClose={() => setLater(false)} onPick={(iso) => void schedule(iso)} busy={!!busy} />}
      </form>
    </div>
  );
}

/** What S/MIME says about a message, in plain words. */
function SmimeBadge({ s }: { s: Smime }) {
  const bad = s.signed && !s.valid || (s.encrypted && !!s.problem && !s.signed);
  const color = bad ? "#FF7185" : s.signed && s.trusted ? "#00CFA6" : "#E7C58B";
  return (
    <span role="status" className="mt-1 inline-flex flex-wrap items-center gap-2 text-[13px] px-2 py-1 rounded-[10px] justify-self-start" style={{ background: `${color}1c`, border: `1px solid ${color}66` }}>
      {s.encrypted && <span className="inline-flex items-center gap-1" style={{ color: "#875CFF" }}><Lock size={13} /> {t("Encrypted")}</span>}
      {s.signed && (s.valid
        ? <span className="inline-flex items-center gap-1" style={{ color }}><ShieldCheck size={13} /> {t("Signed by")}{" "}{s.signer ?? t("the sender")}{s.trusted ? "" : t(" (certificate from an authority SampMail doesn't know)")}</span>
        : <span className="inline-flex items-center gap-1" style={{ color }}><ShieldAlert size={13} /> {t("Signature doesn’t check out")}</span>)}
      {s.problem && <span className="muted">{s.problem}</span>}
    </span>
  );
}

/** What PGP says about a message, in plain words. */
function PgpBadge({ s }: { s: Pgp }) {
  const bad = (s.signed && s.valid === false) || (s.encrypted && !!s.problem && !s.signed);
  const color = bad ? "#FF7185" : s.signed && s.valid ? "#00CFA6" : "#E7C58B";
  return (
    <span role="status" aria-label="PGP" className="mt-1 inline-flex flex-wrap items-center gap-2 text-[13px] px-2 py-1 rounded-[10px] justify-self-start" style={{ background: `${color}1c`, border: `1px solid ${color}66` }}>
      <span className="chip">PGP</span>
      {s.encrypted && <span className="inline-flex items-center gap-1" style={{ color: "#875CFF" }}><Lock size={13} /> {t("Encrypted")}</span>}
      {s.signed && s.valid === true && <span className="inline-flex items-center gap-1" style={{ color }}><ShieldCheck size={13} /> {t("Signed by {who}", { who: s.signer ?? t("the sender") })}</span>}
      {s.signed && s.valid === false && <span className="inline-flex items-center gap-1" style={{ color }}><ShieldAlert size={13} /> {t("Signature doesn’t check out")}</span>}
      {s.fingerprint && <span className="muted font-mono text-[11px]" title={t("Key fingerprint")}>{s.fingerprint.replace(/(.{4})/g, "$1 ").trim()}</span>}
      {s.problem && <span className="muted">{s.problem}</span>}
    </span>
  );
}
