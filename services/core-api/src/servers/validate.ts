import type { DnsResolver } from "../domains/dns-checker.js";
import { fingerprint, type Remote, type Target } from "./remote.js";
import { tcpOpen } from "./probes.js";
import type { Size } from "./recommend.js";

/**
 * Checks before a server is deployed (master spec section 13: "validate actual server access, IP ownership, DNS,
 * outbound SMTP connectivity, resource availability and permissions before provisioning"). Every check really
 * happens: DNS lookups, SSH to the machine, commands run on it. A server can only be deployed when none failed.
 */
export type Status = "pass" | "warn" | "fail";
export interface Check { id: string; title: string; status: Status; message: string; fix?: string; data?: Record<string, unknown> }

export interface ServerUnderTest {
  hostname: string; ipv4: string; ipv6: string | null; sshPort: number; sshUser: string; privateKey: string; publicKey: string;
  pinnedHostKey: string | null; minimum: Size; recommended: Size;
  /** From the hosting provider's inputs: extra sending addresses, the reverse DNS name (default: the host name) and the MX name. */
  extraIpv4?: string[]; ptrHost?: string | null; mxHost?: string | null;
}
export interface CheckDeps { dns: DnsResolver; remote: Remote; apiUrl: string | null; port25Hosts: string[]; dnsbl: string[]; probePort?: (p: number) => number }

const SUPPORTED: Record<string, string[]> = { ubuntu: ["22.04", "24.04"], debian: ["12", "13"] };
const dnsCode = (e: unknown) => (e as NodeJS.ErrnoException).code ?? "";
const gone = (e: unknown) => ["ENOTFOUND", "ENODATA", "NXDOMAIN"].includes(dnsCode(e));
const q = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;

export async function validateServer(s: ServerUnderTest, d: CheckDeps, log: (line: string) => void = () => {}): Promise<{ checks: Check[]; hostKey: string | null }> {
  const checks: Check[] = [];
  const add = (c: Check) => { checks.push(c); log(`${c.status.toUpperCase().padEnd(4)} ${c.title}: ${c.message}`); };
  const host = s.hostname.toLowerCase().replace(/\.$/, "");

  // DNS: the name points at the address, and the address points back at the name (mail providers require both).
  try {
    const a = await d.dns.resolve4!(host);
    add(a.includes(s.ipv4) ? { id: "dns_a", title: "Host name", status: "pass", message: `${host} points to ${s.ipv4}.` }
      : { id: "dns_a", title: "Host name", status: "fail", message: `${host} points to ${a.join(", ")}, not ${s.ipv4}.`, fix: `Set the A record of ${host} to ${s.ipv4}.` });
  } catch (e) {
    add({ id: "dns_a", title: "Host name", status: "fail", message: gone(e) ? `${host} has no A record.` : `DNS lookup failed (${dnsCode(e) || (e as Error).message}).`, fix: `Add an A record: ${host} → ${s.ipv4}.` });
  }
  const ptrName = (s.ptrHost || host).toLowerCase().replace(/\.$/, "");
  const ptrCheck = async (ip: string, id: string, title: string) => {
    try {
      const ptr = (await d.dns.reverse!(ip)).map((x) => x.toLowerCase().replace(/\.$/, ""));
      add(ptr.includes(ptrName) ? { id, title, status: "pass", message: `${ip} points back to ${ptrName}.` }
        : { id, title, status: "fail", message: `${ip} points back to ${ptr.join(", ") || "nothing"}, not ${ptrName}. Gmail and Outlook refuse or junk mail from such servers.`, fix: `In your server provider's panel, set reverse DNS (PTR) of ${ip} to ${ptrName}.` });
    } catch (e) {
      add({ id, title, status: "fail", message: gone(e) ? `${ip} has no reverse DNS.` : `Reverse lookup failed (${dnsCode(e)}).`, fix: `In your server provider's panel, set reverse DNS (PTR) of ${ip} to ${ptrName}.` });
    }
  };
  await ptrCheck(s.ipv4, "ptr", "Reverse DNS");
  // A reverse DNS name other than the host name must itself point to the address (forward-confirmed reverse DNS).
  if (ptrName !== host) {
    const a = await d.dns.resolve4!(ptrName).catch(() => [] as string[]);
    add(a.includes(s.ipv4) ? { id: "ptr_forward", title: "Reverse DNS name", status: "pass", message: `${ptrName} points to ${s.ipv4}.` }
      : { id: "ptr_forward", title: "Reverse DNS name", status: "fail", message: `${ptrName} doesn't point to ${s.ipv4}${a.length ? ` (it points to ${a.join(", ")})` : ""}.`, fix: `Add an A record: ${ptrName} → ${s.ipv4}.` });
  }
  for (const ip of s.extraIpv4 ?? []) await ptrCheck(ip, `ptr_${ip}`, `Reverse DNS of ${ip}`);
  const mxName = (s.mxHost || "").toLowerCase().replace(/\.$/, "");
  if (mxName && mxName !== host) {
    const a = await d.dns.resolve4!(mxName).catch(() => [] as string[]);
    add(a.includes(s.ipv4) ? { id: "mx_host", title: "MX host name", status: "pass", message: `${mxName} points to ${s.ipv4}.` }
      : { id: "mx_host", title: "MX host name", status: "fail", message: `${mxName} doesn't point to ${s.ipv4}, so mail sent to your domains wouldn't arrive here.`, fix: `Add an A record: ${mxName} → ${s.ipv4}.` });
  }
  if (s.ipv6) {
    try {
      const a6 = await d.dns.resolve6!(host);
      const ptr6 = await d.dns.reverse!(s.ipv6).catch(() => [] as string[]);
      const ok = a6.includes(s.ipv6) && ptr6.map((x) => x.toLowerCase().replace(/\.$/, "")).includes(host);
      add({ id: "dns_ipv6", title: "IPv6", status: ok ? "pass" : "warn", message: ok ? `${host} has matching IPv6 records.` : `IPv6 records don't match (AAAA ${a6.join(", ") || "none"}). Mail goes out over IPv4 until they do.`, fix: ok ? undefined : `Add AAAA ${host} → ${s.ipv6} and reverse DNS for ${s.ipv6}.` });
    } catch { add({ id: "dns_ipv6", title: "IPv6", status: "warn", message: `${host} has no AAAA record. Mail goes out over IPv4.` }); }
  }

  // Blocklists: a listed address can't deliver to most providers.
  for (const ip of [s.ipv4, ...(s.extraIpv4 ?? [])]) for (const zone of d.dnsbl) {
    const id = ip === s.ipv4 ? `dnsbl_${zone}` : `dnsbl_${zone}_${ip}`, title = ip === s.ipv4 ? `Blocklist ${zone}` : `Blocklist ${zone} (${ip})`;
    const name = `${ip.split(".").reverse().join(".")}.${zone}`;
    try {
      const r = await d.dns.resolve4!(name);
      // Spamhaus answers 127.255.255.x when it refuses the query (public resolvers): that's not a listing.
      if (r.every((x) => x.startsWith("127.255.255."))) add({ id, title, status: "warn", message: `${zone} refused to answer this DNS resolver, so the address couldn't be checked there.` });
      else add({ id, title, status: "fail", message: `${ip} is listed on ${zone} (${r.join(", ")}).`, fix: `Ask ${zone} to delist the address, or use another address.` });
    } catch (e) {
      add(gone(e) ? { id, title, status: "pass", message: `Not listed on ${zone}.` }
        : { id, title, status: "warn", message: `Couldn't ask ${zone} (${dnsCode(e)}).` });
    }
  }

  // SSH: reachable, the same machine as before, our key signs in, and it can become root without a password.
  const port = d.probePort ? d.probePort(s.sshPort) : s.sshPort;
  const reach = await tcpOpen(s.ipv4, port);
  if (!reach.ok) {
    add({ id: "ssh", title: "SSH", status: "fail", message: `Can't reach SSH at ${s.ipv4}:${s.sshPort} (${reach.detail}).`, fix: `Open port ${s.sshPort} to SampMail's servers and check the address.` });
    return { checks, hostKey: null };
  }
  const hostKey = await d.remote.hostKey(s.ipv4, port);
  if (!hostKey) { add({ id: "ssh", title: "SSH", status: "fail", message: "The SSH server didn't offer an ed25519 host key.", fix: "Use OpenSSH 6.5 or newer with its default host keys." }); return { checks, hostKey: null }; }
  if (s.pinnedHostKey && s.pinnedHostKey.trim() !== hostKey.trim()) {
    add({ id: "ssh", title: "SSH", status: "fail", message: `The server's identity changed (now ${fingerprint(hostKey)}, was ${fingerprint(s.pinnedHostKey)}). This happens when the machine is reinstalled, or when someone is intercepting the connection.`, fix: "If you reinstalled the server, remove it from SampMail and add it again. Otherwise, investigate before continuing." });
    return { checks, hostKey: s.pinnedHostKey };
  }
  const t: Target = { host: s.ipv4, port, user: s.sshUser, privateKey: s.privateKey, hostKey };
  const who = await d.remote.exec(t, "id -un && if [ \"$(id -u)\" = 0 ] || sudo -n true; then echo sudo-ok; fi", 30_000);
  if (who.code !== 0 && !who.stdout.includes(s.sshUser)) {
    add({ id: "ssh", title: "SSH", status: "fail", message: `SampMail's key can't sign in as ${s.sshUser} (${who.stderr.trim().split("\n").pop()}).`, fix: `Add this line to /home/${s.sshUser}/.ssh/authorized_keys (or /root/.ssh/authorized_keys): ${s.publicKey}` });
    return { checks, hostKey };
  }
  add({ id: "ssh", title: "SSH", status: "pass", message: `Signed in as ${s.sshUser}. Server identity ${fingerprint(hostKey)}.` });
  if (!who.stdout.includes("sudo-ok")) {
    add({ id: "sudo", title: "Administrator rights", status: "fail", message: `${s.sshUser} can't become root without a password.`, fix: `Run as root: echo '${s.sshUser} ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/sampmail` });
    return { checks, hostKey };
  }
  add({ id: "sudo", title: "Administrator rights", status: "pass", message: `${s.sshUser} can install and configure software.` });

  // One command gathers the facts; its output is parsed line by line.
  const facts = await d.remote.exec(t, [
    ". /etc/os-release; echo \"os=$ID $VERSION_ID\"",
    "echo \"cpu=$(nproc)\"",
    "echo \"ram_kb=$(awk '/MemTotal/{print $2}' /proc/meminfo)\"",
    "echo \"disk_kb=$(df -Pk / | awk 'NR==2{print $4}')\"",
    `echo "has_ip=$(ip -o addr show 2>/dev/null | grep -cw ${q(s.ipv4)})"`,
    ...(s.extraIpv4 ?? []).map((ip) => `echo "extra_ip ${ip}=$(ip -o addr show 2>/dev/null | grep -cw ${q(ip)})"`),
    `S=$([ "$(id -u)" = 0 ] || echo "sudo -n")`,
    `echo "listen25=$($S ss -ltnpH 'sport = :25' 2>/dev/null | grep -o 'users:(("[^"]*' | head -1 | cut -d'"' -f2)"`,
    // Hosts may carry a port ("host:2525") for testing; real checks use 25.
    `for h in ${d.port25Hosts.map((h) => q(h.includes(":") ? h.replace(":", "/") : `${h}/25`)).join(" ")}; do if timeout 8 bash -c "exec 3<>/dev/tcp/$h" 2>/dev/null; then echo "out25=\${h%/*}"; break; fi; done`,
    d.apiUrl ? `echo "api=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 ${q(d.apiUrl + "/health")})"` : "echo api=skip",
    d.apiUrl ? `echo "whoami=$(curl -s --max-time 10 ${q(d.apiUrl + "/v1/servers/whoami")})"` : "echo whoami=",
  ].join("; "), 90_000);
  const f = Object.fromEntries(facts.stdout.split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]));

  const [osId, osVer] = (f.os ?? "").split(" ");
  add(SUPPORTED[osId]?.some((v) => osVer === v || osVer?.startsWith(v + "."))
    ? { id: "os", title: "Operating system", status: "pass", message: `${osId} ${osVer} is supported.` }
    : { id: "os", title: "Operating system", status: "fail", message: `${f.os || "Unknown system"} isn't supported.`, fix: "Install Ubuntu 24.04 LTS (or 22.04, or Debian 12) on the server." });

  const owned = Number(f.has_ip) > 0;
  let ownedMsg = `${s.ipv4} is on one of the server's network interfaces.`;
  let ownedOk = owned;
  if (!owned && f.whoami) {
    try { const ip = JSON.parse(f.whoami).ip; if (ip === s.ipv4) { ownedOk = true; ownedMsg = `The server's outgoing address is ${s.ipv4} (behind the provider's network address translation).`; } } catch { /* not JSON */ }
  }
  add(ownedOk ? { id: "ip", title: "IP address belongs to this server", status: "pass", message: ownedMsg }
    : { id: "ip", title: "IP address belongs to this server", status: "fail", message: `${s.ipv4} isn't on this server, and its outgoing address is different.`, fix: "Use the server's own public address, or ask your provider to assign this address to it." });

  for (const ip of s.extraIpv4 ?? []) {
    const on = Number(f[`extra_ip ${ip}`]) > 0;
    add(on ? { id: `ip_${ip}`, title: `Additional address ${ip}`, status: "pass", message: `${ip} is on one of the server's network interfaces.` }
      : { id: `ip_${ip}`, title: `Additional address ${ip}`, status: "warn", message: `${ip} isn't on any of the server's network interfaces, so Postfix can't send from it yet. (Providers that translate addresses, like AWS, show only the private one.)`, fix: `Add ${ip} to the server's network configuration (your provider's guide for additional or floating IPs), then run the checks again.` });
  }

  const cpu = Number(f.cpu), ramGb = Math.round(Number(f.ram_kb) / 1024 / 1024 * 10) / 10, diskGb = Math.round(Number(f.disk_kb) / 1024 / 1024);
  const short = [cpu < s.minimum.cpu && `${cpu} CPU (needs ${s.minimum.cpu})`, ramGb + 0.3 < s.minimum.ramGb && `${ramGb} GB memory (needs ${s.minimum.ramGb})`, diskGb < s.minimum.diskGb && `${diskGb} GB free disk (needs ${s.minimum.diskGb})`].filter(Boolean);
  const under = [cpu < s.recommended.cpu && "CPU", ramGb + 0.3 < s.recommended.ramGb && "memory", diskGb < s.recommended.diskGb && "disk"].filter(Boolean);
  add(short.length ? { id: "resources", title: "Resources", status: "fail", message: `Too small: ${short.join(", ")}.`, fix: "Resize the server, or lower the expected users and storage in the wizard." }
    : { id: "resources", title: "Resources", status: under.length ? "warn" : "pass", message: `${cpu} CPU, ${ramGb} GB memory, ${diskGb} GB free disk.${under.length ? ` Below the recommended ${s.recommended.cpu} CPU / ${s.recommended.ramGb} GB / ${s.recommended.diskGb} GB for ${under.join(", ")}.` : ""}` });

  add(!f.listen25 || f.listen25 === "master" ? { id: "port25_free", title: "Port 25 free", status: "pass", message: f.listen25 ? "Postfix already listens on port 25; it'll be reconfigured." : "Nothing else listens on port 25." }
    : { id: "port25_free", title: "Port 25 free", status: "fail", message: `Another program (${f.listen25}) listens on port 25.`, fix: `Remove ${f.listen25} from the server first.` });

  add(f.out25 ? { id: "outbound25", title: "Outgoing mail (port 25)", status: "pass", message: `The server can reach ${f.out25} on port 25.` }
    : { id: "outbound25", title: "Outgoing mail (port 25)", status: "fail", message: "The server can't connect out on port 25, so it couldn't deliver mail. Many providers block it on new accounts.", fix: "Ask your provider to unblock outgoing port 25 (or choose a provider that allows it)." });

  if (d.apiUrl) add(f.api === "200" ? { id: "api", title: "Reaches SampMail", status: "pass", message: `The server reaches ${d.apiUrl}.` }
    : { id: "api", title: "Reaches SampMail", status: "fail", message: `The server can't reach ${d.apiUrl} (got ${f.api || "no answer"}). Shared inboxes, bounces and DKIM keys need it.`, fix: "Allow the server to connect to the API address (firewall, DNS)." });

  return { checks, hostKey };
}

/** Which of the zones list this IPv4 address (Spamhaus "refused" answers don't count), and which couldn't be asked. */
export async function blocklisted(dns: DnsResolver, ip: string, zones: string[]): Promise<{ listed: string[]; unknown: string[] }> {
  const listed: string[] = [], unknown: string[] = [];
  for (const zone of zones) {
    try {
      const r = await dns.resolve4!(`${ip.split(".").reverse().join(".")}.${zone}`);
      if (r.every((x) => x.startsWith("127.255.255."))) unknown.push(zone); else listed.push(zone);
    } catch (e) { if (!gone(e)) unknown.push(zone); }
  }
  return { listed, unknown };
}
