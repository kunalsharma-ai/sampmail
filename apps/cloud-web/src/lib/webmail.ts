import { API_URL, ApiError } from "@/lib/api";
import { t } from "./i18n";
import { keep, kept } from "@/lib/offline";

/** Webmail: its own sign-in with the mailbox password, kept for this tab only. */
const KEY = "sampmail.webmail";
export const store = {
  get: () => { try { return sessionStorage.getItem(KEY); } catch { return null; } },
  set: (t: string | null) => { try { if (t) sessionStorage.setItem(KEY, t); else sessionStorage.removeItem(KEY); } catch { /* blocked */ } },
};

export async function wm<T = any>(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, body?: unknown, raw = false): Promise<T> {
  const token = store.get();
  let res: Response;
  try {
    res = await fetch(`${API_URL}/v1/webmail${path}`, { method, headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(token ? { "x-webmail-session": token } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch {
    // Offline: mail kept on this device, when the person turned that on.
    const k = method === "GET" && !raw ? await kept(path) : undefined;
    if (k) return k.data as T;
    throw new ApiError(0, "network", t("Can't reach SampMail. Check your connection and try again."));
  }
  if (raw && res.ok) return (await res.blob()) as T;
  const data = await res.json().catch(() => null);
  if (res.ok && method === "GET" && !raw) void keep(path, data);
  if (!res.ok) throw new ApiError(res.status, data?.error ?? "error", typeof data?.message === "string" ? data.message : t("Something went wrong. Try again."), data?.fields ?? []);
  return data as T;
}

