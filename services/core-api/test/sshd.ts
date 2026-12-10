import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";

/** A private OpenSSH server for tests (its own host key and authorized_keys file). Needs root and /usr/sbin/sshd. */
export const canRunSshd = (() => {
  try { execFileSync("/usr/sbin/sshd", ["-V"], { stdio: "ignore" }); } catch (e) { if ((e as { status?: number }).status === undefined) return false; }
  return process.getuid?.() === 0;
})();

export async function startSshd(extraConfig: string[] = []): Promise<{ port: number; user: string; keysFile: string; authorize: (publicKey: string) => void; stop: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), "sm-sshd-"));
  chmodSync(dir, 0o755);
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", join(dir, "host_ed25519")]);
  writeFileSync(join(dir, "authorized_keys"), "", { mode: 0o600 });
  const port = 22000 + Math.floor(Math.random() * 10000);
  writeFileSync(join(dir, "sshd_config"), [
    `Port ${port}`, "ListenAddress 127.0.0.1", `HostKey ${join(dir, "host_ed25519")}`, `AuthorizedKeysFile ${join(dir, "authorized_keys")}`,
    "PasswordAuthentication no", "KbdInteractiveAuthentication no", "PermitRootLogin prohibit-password", "UsePAM no", "StrictModes no", `PidFile ${join(dir, "pid")}`, ...extraConfig,
  ].join("\n") + "\n");
  execFileSync("mkdir", ["-p", "/run/sshd"]);
  const proc: ChildProcess = spawn("/usr/sbin/sshd", ["-D", "-e", "-f", join(dir, "sshd_config")], { stdio: "ignore" });
  await new Promise((r) => setTimeout(r, 800));
  return {
    port, user: userInfo().username, keysFile: join(dir, "authorized_keys"),
    authorize: (k) => writeFileSync(join(dir, "authorized_keys"), k.trim() + "\n", { mode: 0o600, flag: "a" }),
    stop: () => proc.kill("SIGTERM"),
  };
}
