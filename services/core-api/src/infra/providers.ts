/**
 * Cloud provider APIs SampMail can create mail servers with: Hetzner Cloud, DigitalOcean and Vultr. Each gets the
 * same small interface: check the token, create a machine with SampMail's SSH key, read its addresses, set reverse
 * DNS (mail providers require it), and delete it. Plain HTTPS calls to each provider's documented REST API.
 *
 * Port 25: all three block outgoing port 25 on new accounts until you ask them to lift it. A cloud account records
 * whether that's been done; until then servers created there can't send to the internet, and the checks say so.
 */
export type Provider = "hetzner" | "digitalocean" | "vultr";

export interface Machine { id: string; status: "starting" | "running" | "off" | "unknown"; ipv4: string | null; ipv6: string | null }
export interface CreateSpec { name: string; hostname: string; region: string; size: string; image: string; userData: string }

export interface CloudApi {
  check(): Promise<{ regions: string[] }>;
  create(s: CreateSpec): Promise<Machine>;
  get(id: string): Promise<Machine | null>;
  setReverseDns(id: string, ip: string, hostname: string): Promise<"set" | "automatic">;
  remove(id: string): Promise<void>;
}

export const PROVIDERS: Record<Provider, { name: string; apiUrl: string; image: string; region: string; size: string; port25: string; rdns: string }> = {
  hetzner: { name: "Hetzner Cloud", apiUrl: "https://api.hetzner.cloud/v1", image: "ubuntu-24.04", region: "fsn1", size: "cx32",
    port25: "Hetzner blocks outgoing port 25 on new accounts; ask Hetzner support to unblock it once the first invoice is paid.", rdns: "Set by SampMail through the API." },
  digitalocean: { name: "DigitalOcean", apiUrl: "https://api.digitalocean.com/v2", image: "ubuntu-24-04-x64", region: "blr1", size: "s-2vcpu-4gb",
    port25: "DigitalOcean blocks outgoing port 25 on droplets; ask DigitalOcean support to lift it for the account.", rdns: "Automatic: DigitalOcean uses the droplet's name, which SampMail sets to the host name." },
  vultr: { name: "Vultr", apiUrl: "https://api.vultr.com/v2", image: "2284", region: "blr", size: "vc2-2c-4gb",
    port25: "Vultr blocks outgoing port 25 on new accounts; open a ticket asking Vultr to unblock SMTP.", rdns: "Set by SampMail through the API." },
};

export class CloudError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

/** cloud-init for a new machine: SampMail's SSH key for root, and nothing else (the server wizard's playbook does the rest). */
export function userData(publicKey: string, hostname: string) {
  return `#cloud-config\nhostname: ${hostname.split(".")[0]}\nfqdn: ${hostname}\nprefer_fqdn_over_hostname: true\ndisable_root: false\nssh_pwauth: false\nusers:\n  - name: root\n    ssh_authorized_keys:\n      - ${publicKey.trim()}\n`;
}

async function http(base: string, token: string, method: string, path: string, body?: unknown) {
  let res: Response;
  try {
    res = await fetch(base + path, { method, headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20_000) });
  } catch (e) {
    throw new CloudError(0, `couldn't reach the provider (${(e as Error).message})`);
  }
  const text = await res.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  if (res.status === 404 && method === "GET") return null;
  if (!res.ok) {
    const msg = data?.error?.message ?? data?.message ?? data?.error ?? text.slice(0, 200) ?? `HTTP ${res.status}`;
    throw new CloudError(res.status, res.status === 401 || res.status === 403 ? "the provider refused the API token" : `the provider said: ${typeof msg === "string" ? msg : JSON.stringify(msg)}`);
  }
  return data;
}

const stripMask = (ip: string | null | undefined) => (ip ? ip.split("/")[0] : null);

function hetzner(base: string, token: string): CloudApi {
  const m = (s: any): Machine => ({ id: String(s.id), status: s.status === "running" ? "running" : s.status === "off" ? "off" : ["initializing", "starting"].includes(s.status) ? "starting" : "unknown",
    ipv4: s.public_net?.ipv4?.ip ?? null,
    // Hetzner gives each server a /64; SampMail uses its ::1.
    ipv6: s.public_net?.ipv6?.ip ? `${stripMask(s.public_net.ipv6.ip)!.replace(/::$/, "")}::1` : null });
  return {
    async check() { const d = await http(base, token, "GET", "/locations"); return { regions: (d?.locations ?? []).map((l: any) => l.name) }; },
    async create(s) {
      const d = await http(base, token, "POST", "/servers", { name: s.hostname, server_type: s.size, image: s.image, location: s.region, user_data: s.userData, start_after_create: true, public_net: { enable_ipv4: true, enable_ipv6: true }, labels: { "managed-by": "sampmail" } });
      return m(d.server);
    },
    async get(id) { const d = await http(base, token, "GET", `/servers/${encodeURIComponent(id)}`); return d ? m(d.server) : null; },
    async setReverseDns(id, ip, hostname) { await http(base, token, "POST", `/servers/${encodeURIComponent(id)}/actions/change_dns_ptr`, { ip, dns_ptr: hostname }); return "set"; },
    async remove(id) { await http(base, token, "DELETE", `/servers/${encodeURIComponent(id)}`); },
  };
}

function digitalocean(base: string, token: string): CloudApi {
  const m = (d: any): Machine => ({ id: String(d.id), status: d.status === "active" ? "running" : d.status === "new" ? "starting" : d.status === "off" ? "off" : "unknown",
    ipv4: d.networks?.v4?.find((n: any) => n.type === "public")?.ip_address ?? null, ipv6: d.networks?.v6?.find((n: any) => n.type === "public")?.ip_address ?? null });
  return {
    async check() { const d = await http(base, token, "GET", "/regions"); return { regions: (d?.regions ?? []).filter((r: any) => r.available).map((r: any) => r.slug) }; },
    async create(s) {
      // The droplet's name becomes its reverse DNS, so it's the full host name.
      const d = await http(base, token, "POST", "/droplets", { name: s.hostname, region: s.region, size: s.size, image: s.image, user_data: s.userData, ipv6: true, monitoring: true, tags: ["sampmail"] });
      return m(d.droplet);
    },
    async get(id) { const d = await http(base, token, "GET", `/droplets/${encodeURIComponent(id)}`); return d ? m(d.droplet) : null; },
    async setReverseDns() { return "automatic"; },
    async remove(id) { await http(base, token, "DELETE", `/droplets/${encodeURIComponent(id)}`); },
  };
}

function vultr(base: string, token: string): CloudApi {
  const m = (i: any): Machine => ({ id: String(i.id), status: i.status === "active" && i.power_status === "running" ? "running" : i.status === "pending" ? "starting" : i.power_status === "stopped" ? "off" : "unknown",
    ipv4: i.main_ip && i.main_ip !== "0.0.0.0" ? i.main_ip : null, ipv6: i.v6_main_ip || null });
  return {
    async check() { const d = await http(base, token, "GET", "/regions"); return { regions: (d?.regions ?? []).map((r: any) => r.id) }; },
    async create(s) {
      const d = await http(base, token, "POST", "/instances", { region: s.region, plan: s.size, os_id: Number(s.image), label: s.hostname, hostname: s.hostname, enable_ipv6: true, user_data: Buffer.from(s.userData).toString("base64"), tags: ["sampmail"] });
      return m(d.instance);
    },
    async get(id) { const d = await http(base, token, "GET", `/instances/${encodeURIComponent(id)}`); return d ? m(d.instance) : null; },
    async setReverseDns(id, ip, hostname) {
      await http(base, token, "POST", `/instances/${encodeURIComponent(id)}/${ip.includes(":") ? "ipv6" : "ipv4"}/reverse`, { ip, reverse: hostname });
      return "set";
    },
    async remove(id) { await http(base, token, "DELETE", `/instances/${encodeURIComponent(id)}`); },
  };
}

export function cloudApi(provider: Provider, token: string, apiUrl?: string | null): CloudApi {
  const base = (apiUrl || PROVIDERS[provider].apiUrl).replace(/\/+$/, "");
  return provider === "hetzner" ? hetzner(base, token) : provider === "digitalocean" ? digitalocean(base, token) : vultr(base, token);
}
