import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * SSH to the servers SampMail manages, with the OpenSSH client: one key pair per server (made here, the private half
 * stored encrypted), and the server's host key pinned after the first contact, so a different machine answering at
 * that address later is refused.
 */
export interface Target { host: string; port: number; user: string; privateKey: string; hostKey: string }
export interface ExecResult { code: number; stdout: string; stderr: string }

export interface Remote {
  newKeyPair(comment: string): Promise<{ publicKey: string; privateKey: string }>;
  /** The server's ed25519 host key ("ssh-ed25519 AAAA…"), or null when nothing answers. */
  hostKey(host: string, port: number): Promise<string | null>;
  exec(t: Target, command: string, timeoutMs?: number): Promise<ExecResult>;
  /** Writes the key and known_hosts files for another program (ansible), runs fn, and always removes them. */
  withFiles<T>(t: Target, fn: (files: { dir: string; key: string; knownHosts: string }) => Promise<T>): Promise<T>;
}

export function fingerprint(hostKey: string): string {
  const blob = Buffer.from(hostKey.trim().split(/\s+/)[1] ?? "", "base64");
  return "SHA256:" + createHash("sha256").update(blob).digest("base64").replace(/=+$/, "");
}

function run(cmd: string, args: string[], timeoutMs: number, input?: string): Promise<ExecResult> {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    const timer = setTimeout(() => { stderr += `\n(timed out after ${Math.round(timeoutMs / 1000)}s)`; p.kill("SIGKILL"); }, timeoutMs);
    p.stdout.on("data", (d) => { if (stdout.length < 1_000_000) stdout += d; });
    p.stderr.on("data", (d) => { if (stderr.length < 200_000) stderr += d; });
    p.on("error", (e) => { clearTimeout(timer); resolve({ code: 127, stdout, stderr: stderr + e.message }); });
    p.on("close", (code) => { clearTimeout(timer); resolve({ code: code ?? 255, stdout, stderr }); });
    if (input !== undefined) p.stdin.end(input); else p.stdin.end();
  });
}

const knownHostsLine = (host: string, port: number, key: string) => `${port === 22 ? host : `[${host}]:${port}`} ${key.trim()}\n`;

export class OpenSshRemote implements Remote {
  constructor(private bin = { ssh: "ssh", keygen: "ssh-keygen", keyscan: "ssh-keyscan" }) {}

  async newKeyPair(comment: string) {
    const dir = await mkdtemp(join(tmpdir(), "sm-key-"));
    try {
      const r = await run(this.bin.keygen, ["-q", "-t", "ed25519", "-N", "", "-C", comment, "-f", join(dir, "id")], 20_000);
      if (r.code !== 0) throw new Error(`ssh-keygen failed: ${r.stderr.trim()}`);
      return { privateKey: await readFile(join(dir, "id"), "utf8"), publicKey: (await readFile(join(dir, "id.pub"), "utf8")).trim() };
    } finally { await rm(dir, { recursive: true, force: true }); }
  }

  async hostKey(host: string, port: number) {
    const r = await run(this.bin.keyscan, ["-T", "8", "-t", "ed25519", "-p", String(port), host], 20_000);
    const line = r.stdout.split("\n").find((l) => / ssh-ed25519 /.test(l) && !l.startsWith("#"));
    return line ? line.trim().split(/\s+/).slice(1, 3).join(" ") : null;
  }

  async withFiles<T>(t: Target, fn: (files: { dir: string; key: string; knownHosts: string }) => Promise<T>) {
    const dir = await mkdtemp(join(tmpdir(), "sm-ssh-"));
    const key = join(dir, "id"), knownHosts = join(dir, "known_hosts");
    try {
      await writeFile(key, t.privateKey.endsWith("\n") ? t.privateKey : t.privateKey + "\n", { mode: 0o600 });
      await writeFile(knownHosts, knownHostsLine(t.host, t.port, t.hostKey), { mode: 0o600 });
      return await fn({ dir, key, knownHosts });
    } finally { await rm(dir, { recursive: true, force: true }); }
  }

  sshOptions(f: { key: string; knownHosts: string }) {
    return ["-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", `UserKnownHostsFile=${f.knownHosts}`, "-o", "GlobalKnownHostsFile=/dev/null",
      "-o", "IdentitiesOnly=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15", "-i", f.key];
  }

  exec(t: Target, command: string, timeoutMs = 60_000) {
    return this.withFiles(t, (f) => run(this.bin.ssh, [...this.sshOptions(f), "-p", String(t.port), `${t.user}@${t.host}`, "--", command], timeoutMs));
  }
}
