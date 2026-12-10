import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Config } from "../config.js";
import type { Remote, Target } from "./remote.js";
import { OpenSshRemote } from "./remote.js";

/**
 * Runs the Ansible playbook in infrastructure/ansible against one server over SSH, with the server's own key and
 * pinned host key, streaming the output to `onOutput`. Resolves with the playbook's exit code.
 */
export interface PlaybookRun { target: Target; hostname: string; vars: Record<string, unknown>; onOutput: (chunk: string) => void; timeoutMs?: number }

export class AnsibleRunner {
  constructor(private p: NonNullable<Config["provisioning"]>, private remote: Remote) {}

  async run(r: PlaybookRun): Promise<number> {
    return this.remote.withFiles(r.target, async (f) => {
      const inventory = join(f.dir, "inventory.ini"), vars = join(f.dir, "vars.json");
      await writeFile(inventory, `[mail]\n${r.hostname} ansible_host=${r.target.host} ansible_port=${r.target.port} ansible_user=${r.target.user}\n`, { mode: 0o600 });
      await writeFile(vars, JSON.stringify(r.vars), { mode: 0o600 });
      const sshArgs = this.remote instanceof OpenSshRemote ? this.remote.sshOptions(f).filter((x) => x !== "-i" && x !== f.key).join(" ") : "";
      return new Promise<number>((resolve) => {
        const child = spawn(this.p.ansibleBin, ["-i", inventory, join(this.p.playbookDir, "site.yml"), "-e", `@${vars}`, "--private-key", f.key], {
          cwd: this.p.playbookDir,
          env: { ...process.env, ANSIBLE_CONFIG: join(this.p.playbookDir, "ansible.cfg"), ANSIBLE_HOST_KEY_CHECKING: "True", ANSIBLE_SSH_ARGS: sshArgs, ANSIBLE_NOCOLOR: "1", ANSIBLE_FORCE_COLOR: "0", PYTHONUNBUFFERED: "1" },
          stdio: ["ignore", "pipe", "pipe"],
        });
        const timer = setTimeout(() => { r.onOutput("\n[SampMail] The deploy took too long and was stopped.\n"); child.kill("SIGTERM"); }, r.timeoutMs ?? 45 * 60_000);
        child.stdout.on("data", (d) => r.onOutput(d.toString()));
        child.stderr.on("data", (d) => r.onOutput(d.toString()));
        child.on("error", (e) => { clearTimeout(timer); r.onOutput(`\n[SampMail] Couldn't start ${this.p.ansibleBin}: ${e.message}\n`); resolve(127); });
        child.on("close", (code) => { clearTimeout(timer); resolve(code ?? 1); });
      });
    });
  }
}
