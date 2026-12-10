/**
 * Offline reading for webmail, off unless the person turns it on for their mailbox on this device. Folders, message
 * lists, messages they open, contacts, calendar, tasks and notes are kept in this browser's IndexedDB and shown when
 * SampMail can't be reached. Attachments aren't kept. Closing the mailbox or turning it off deletes everything kept.
 */
const DB = "sampmail-offline", STORE = "responses", FLAG = "sampmail.offline.";
let active: string | null = null;

export const offline = {
  enabled: (address: string) => { try { return localStorage.getItem(FLAG + address.toLowerCase()) === "on"; } catch { return false; } },
  /** Which mailbox's requests to keep (null: none). Remembered for this tab, so a reload without a connection works. */
  use(address: string | null) {
    active = address && this.enabled(address) ? address.toLowerCase() : null;
    try { if (active) sessionStorage.setItem(FLAG + "tab", active); else sessionStorage.removeItem(FLAG + "tab"); } catch { /* blocked */ }
  },
  /** The mailbox this tab kept mail for, if any. */
  tab: () => { try { return sessionStorage.getItem(FLAG + "tab"); } catch { return null; } },
  async set(address: string, on: boolean) {
    try { if (on) localStorage.setItem(FLAG + address.toLowerCase(), "on"); else localStorage.removeItem(FLAG + address.toLowerCase()); } catch { /* storage blocked */ }
    if (!on) await this.clear(address);
    this.use(address);
  },
  async clear(address: string) {
    const a = address.toLowerCase();
    await idb("readwrite", (s) => s.delete(IDBKeyRange.bound(`${a}|`, `${a}|￿`))).catch(() => null);
  },
  async count(address: string) {
    const a = address.toLowerCase();
    return (await idb("readonly", (s) => s.count(IDBKeyRange.bound(`${a}|`, `${a}|￿`))).catch(() => 0)) as number;
  },
};

/** Paths worth keeping: reading, not actions, and not attachments (which can be large). */
const KEEP = /^\/(me|folders|settings|contacts(\?.*)?|calendars|events(\?.*)?|tasks|notes(\/\d+)?|messages\?.*|messages\/\d+\?folder=[^&]*)$/;

function open(): Promise<IDBDatabase> {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
}
async function idb<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  try {
    return await new Promise<T>((res, rej) => { const t = db.transaction(STORE, mode); const q = fn(t.objectStore(STORE)); t.oncomplete = () => res(q.result); t.onerror = () => rej(t.error); });
  } finally { db.close(); }
}

export async function keep(path: string, data: unknown) {
  if (!active || !KEEP.test(path) || typeof indexedDB === "undefined") return;
  await idb("readwrite", (s) => s.put({ data, at: Date.now() }, `${active}|${path}`)).catch(() => null);
}

/** A kept answer for this path, or undefined. Tells the page it's showing saved data. */
export async function kept(path: string): Promise<{ data: unknown; at: number } | undefined> {
  if (!active || !KEEP.test(path) || typeof indexedDB === "undefined") return undefined;
  const r = await idb("readonly", (s) => s.get(`${active}|${path}`)).catch(() => undefined) as { data: unknown; at: number } | undefined;
  if (r) window.dispatchEvent(new CustomEvent("sampmail:offline-data", { detail: { at: r.at } }));
  return r;
}
