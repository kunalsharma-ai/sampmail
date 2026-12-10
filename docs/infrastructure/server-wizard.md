# Mail server wizard

**Mail Servers** in the web app has two lists: the organisation's own servers (needs `servers.manage`, which Owners,
Organisation Admins and Infrastructure Admins have; an Infrastructure Admin can be limited to particular servers) and,
for the platform team, **SampMail platform** servers (needs `platform.infrastructure`: Super Admin or Infrastructure
Admin, with MFA). Both create, check, deploy and watch real mail servers. Nothing is simulated: SampMail signs in over SSH and runs
the Ansible playbook in [`infrastructure/ansible`](../../infrastructure/ansible).

## The ten steps

1. **Server type**: dedicated, shared, your VPS, private cloud, on premises, hybrid, module server.
2. **Hosting and address**: provider, region, host name (e.g. `mx1.mail.example.com`), public IPv4 (+ IPv6), SSH port and user (root, or a user with password-less sudo).
3. **Purpose**: mailboxes, app emails, campaigns or everything.
4. **Users**, 5. **Volume** (emails a day), 6. **Storage** per mailbox.
7. **Domains** the server handles (organisation servers: that organisation's domains only).
8. **Security**: ClamAV, POP3, MTA-STS mode, blocklist checks, backup retention.
9. **Review**: the API's sizing (minimum and recommended CPU/RAM/disk), the DNS records to add (A, PTR, AAAA, and MX/SPF for mailbox servers) and, for busy sending servers, an IP warm-up plan.
10. **Create**: SampMail makes an SSH key just for this server (the private half is encrypted with `SAMPMAIL_SECRET_KEY`) and shows the public half to put in `authorized_keys`.

## Checks before deploy

**Run checks** connects and looks, changing nothing: A record and reverse DNS match, IPv6 if given, the IP on public
blocklists (`DNSBL_ZONES`), SSH reachable and the server's host key (pinned on first contact; a changed key stops
everything until the server is removed and added again), sign-in with SampMail's key, root/sudo, the operating system
(Ubuntu 22.04/24.04, Debian 12/13), that the IP belongs to the machine, CPU/memory/disk against the plan, nothing else
on port 25, outgoing port 25 to `PORT25_PROBE_HOSTS`, and that the server reaches the API. **Deploy** is allowed only
after checks with no failures in the last 24 hours.

## Deploy, versions and rollback

Deploy writes an inventory and the plan's variables and runs `ansible-playbook site.yml` against the server with
SampMail's key and the pinned host key (45-minute limit). The log streams into the web app. Afterwards the API checks
from outside: SMTP on 25 with STARTTLS, submission on 587 (STARTTLS) and 465 (TLS), IMAPS on 993. Only when the
playbook and those checks pass is the server marked running at that plan version; otherwise it is marked failed and
the previous version stays recorded as running.

Changing the plan makes a new version. **Deploy this** on an older version rolls back to it.

## Health

Every `SERVER_HEALTH_MINUTES` (and on **Health check**) the API runs `sampmail-health` over SSH (Postfix, Dovecot,
Rspamd, Redis, ClamAV, queue size, disk) and the outside probes; a failure marks the server *Needs attention*.

## What the playbook sets up

Postfix (SampMail's database through read-only views, postscreen, submission 587/465 with sign-in and sender checks,
an API relay port 2525 for the API's networks only, IP pools chosen by the `X-SampMail-Pool` header and stripped before
sending), Dovecot (IMAPS, optional POP3S, LMTP, quotas), Rspamd (spam scoring, DKIM and ARC signing with keys synced
from the API every 5 minutes by `sampmail-dkim-sync`, ClamAV), TLS (Let's Encrypt), the shared-inbox and bounce pipes,
Prometheus exporters (9100, 9154), and nightly backups with SHA-256 checksums (`sampmail-backup`, `sampmail-restore`).
Run it by hand with `ansible-playbook -i inventory.ini site.yml -e @vars.yml` (see `group_vars.example.yml`).

## How it is tested

- `services/core-api/test/e2e/servers.test.ts`: the API against a real private sshd (checks run real commands; deploy runs a stand-in playbook program), outside probes, failures never marked deployed, versions and rollback, host-key change refused, permissions and scopes.
- CI job `mail-server`: runs the real playbook twice on a fresh Ubuntu 24.04 runner against a running API and database, then `infrastructure/ansible/tests/smoke.sh` checks delivery, aliases, unknown addresses, GTUBE spam and EICAR virus refused, IMAPS, submission with DKIM, no open relay, the pool transport, DKIM sync, health, exporters, backup, restore and a damaged backup refused.
- `apps/cloud-web/e2e/live-servers.mjs`: the web wizard end to end against `test/servers-sandbox.ts`.

## IP pools and failover

Mail Servers → **SampMail platform** → **IP pools** (platform team, `platform.infrastructure`). A pool is a named group
of sending addresses, one per server: `otp`, `transactional`, `marketing`, or `dedicated` (belongs to one
organisation, e.g. one that bought the dedicated IP add-on). Each address has the host name it introduces itself with,
which must match its reverse DNS. A new address is used only after its server is deployed again (the playbook adds a
Postfix transport per pool that sends from that address).

For each message the delivery worker picks the pool: the module's own choice (organisations pick under Mail Servers →
Sending addresses), else the organisation's dedicated pool, else by kind (sign-in codes → `otp`, then
`transactional`; campaigns and workflows → `marketing`; everything else → `transactional`). It hands the message,
marked `X-SampMail-Pool`, to a deployed sending server that has a working address in that pool, spreading messages
over them. A server whose relay port doesn't answer is skipped for 2 minutes (shared by all API servers in
`relay_health`) and the next one takes the mail; `SMTP_RELAY_HOST`, if set, is the last resort. When a pool has no
usable address, mail goes out without a pool through any sending server rather than waiting.

Every `POOL_BLOCKLIST_MINUTES` (60) the API looks every address up on `DNSBL_ZONES`. A listed address stops sending
(state *Blocklisted*, audit event `pool.ip_listed`) and comes back by itself once it's clean. Addresses can also be
paused by hand. The API reaches servers' relay ports with STARTTLS (`SERVER_RELAY_TLS=require`, the default).
