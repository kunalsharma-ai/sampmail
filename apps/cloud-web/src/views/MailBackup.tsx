"use client";

import { useState } from "react";
import { Download, Upload } from "lucide-react";
import { API_URL } from "@/lib/api";
import { store } from "@/lib/webmail";
import { useStore } from "@/lib/store";

/** Download a folder as an mbox file, or restore an mbox file into a folder. */
export function MailBackup({ folders, onExpired }: { folders: string[]; onExpired: () => void }) {
  const { notify } = useStore();
  const [folder, setFolder] = useState(folders.includes("INBOX") ? "INBOX" : folders[0] ?? "INBOX");
  const [target, setTarget] = useState("Restored");
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState<"out" | "in" | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const headers = () => ({ "x-webmail-session": store.get() ?? "" });
  const check = async (res: Response) => {
    if (res.status === 401) { onExpired(); throw new Error("Signed out."); }
    if (!res.ok) throw new Error((await res.json().catch(() => null))?.message ?? "That didn't work. Try again.");
  };
  const download = async () => {
    setBusy("out"); setErr(null);
    try {
      const res = await fetch(`${API_URL}/v1/webmail/export?folder=${encodeURIComponent(folder)}`, { headers: headers() });
      await check(res);
      const blob = await res.blob();
      const name = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? "mail.mbox";
      const u = URL.createObjectURL(blob); const a = document.createElement("a"); a.href = u; a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(u), 10_000);
    } catch (e) { setErr((e as Error).message); } finally { setBusy(null); }
  };
  const restore = async () => {
    if (!file) return;
    setBusy("in"); setErr(null);
    try {
      const res = await fetch(`${API_URL}/v1/webmail/import-mbox?folder=${encodeURIComponent(target.trim() || "Restored")}`, { method: "POST", headers: { ...headers(), "content-type": "application/mbox" }, body: file });
      await check(res);
      const r = await res.json();
      notify(`Restored ${r.added} message${r.added === 1 ? "" : "s"} into “${r.folder}”.`); setFile(null);
    } catch (e) { setErr((e as Error).message); } finally { setBusy(null); }
  };
  return (
    <div className="grid gap-4">
      <p className="muted text-[14px] m-0">An mbox file is a standard copy of a mail folder. Thunderbird, Apple Mail and most mail programs can open it, and you can restore it here at any time.</p>
      <div className="flex gap-2 items-end flex-wrap">
        <div className="field"><label htmlFor="bk-folder">Folder to download</label>
          <select id="bk-folder" className="input" value={folder} onChange={(e) => setFolder(e.target.value)}>{folders.map((f) => <option key={f} value={f}>{f === "INBOX" ? "Inbox" : f}</option>)}</select></div>
        <button className="btn btn-primary" onClick={() => void download()} disabled={!!busy}><Download size={14} /> {busy === "out" ? "Preparing…" : "Download as mbox"}</button>
      </div>
      <div className="flex gap-2 items-end flex-wrap">
        <div className="field"><label htmlFor="bk-file">mbox file to restore (up to 50 MB)</label><input id="bk-file" type="file" accept=".mbox,application/mbox,text/plain" className="input" onChange={(e) => setFile(e.target.files?.[0] ?? null)} /></div>
        <div className="field"><label htmlFor="bk-target">Into folder</label><input id="bk-target" className="input" value={target} onChange={(e) => setTarget(e.target.value)} /></div>
        <button className="btn" onClick={() => void restore()} disabled={!file || !!busy || (file?.size ?? 0) > 50 * 1048576}><Upload size={14} /> {busy === "in" ? "Restoring…" : "Restore"}</button>
      </div>
      {err && <div role="alert" className="tone-danger text-[14px]">{err}</div>}
    </div>
  );
}
