# Mail server wizard

**Mail Servers** in the web app has two lists: the organisation's own servers (needs `servers.manage`, which Owners,
Organisation Admins and Infrastructure Admins have; an Infrastructure Admin can be limited to particular servers) and,
for the platform team, **SampMail platform** servers (needs `platform.infrastructure`: Super Admin or Infrastructure
Admin, with MFA). Both create, check, deploy and watch real mail servers. Nothing is simulated: SampMail signs in over SSH and runs
the Ansible playbook in [`infrastructure/ansible`](../../infrastructure/ansible).

## The ten steps

1. **Server type**: dedicated, shared, your VPS, private cloud, on premises, hybrid, module server.
2. **Hosting and address**: the hosting provider (from the list the platform team keeps, see below, or **Other** with its name and region typed in), host name (e.g. `mx1.mail.example.com`), public IPv4, SSH port and user (root, or a user with password-less sudo), then the provider's own inputs: usually region, additional IPv4 addresses, IPv6, reverse DNS (PTR) name and MX host name, plus anything the provider needs (an AWS Elastic IP allocation ID, a Hetzner server ID). The step shows the provider's outgoing port 25 policy and where to set reverse DNS there. Problems with these answers bring you back to this step with the message next to the input.
3. **Purpose**: mailboxes, app emails, campaigns or everything.
4. **Users**, 5. **Volume** (emails a day), 6. **Storage** per mailbox.
7. **Domains** the server handles (organisation servers: that organisation's domains only).
8. **Security**: ClamAV, POP3, MTA-STS mode, blocklist checks, backup retention.
9. **Review**: the API's sizing (minimum and recommended CPU/RAM/disk), the DNS records to add (A, PTR, AAAA, and MX/SPF for mailbox servers) and, for busy sending servers, an IP warm-up plan.
10. **Create**: SampMail makes an SSH key just for this server (the private half is encrypted with `SAMPMAIL_SECRET_KEY`) and shows the public half to put in `authorized_keys`.

## Hosting providers

**Super Admin → Hosting providers** (view: `platform.view`; add, edit, switch off and delete: `platform.infrastructure`)
lists the providers offered in step 2. Each has a name, short id, the regions offered, its outgoing port 25 policy
(open, opened on request, blocked by default, unknown), where to set reverse DNS, notes shown in the wizard, and the
inputs the wizard asks for, in order, each with a label, key, type (text, number, choice, IPv4 address, list of IPv4
addresses, IPv6 address, host name), help text, example and whether it is required.

Five keys mean something to SampMail and keep their type: `region` (a choice of the regions above, or text when there is
no region list), `additional_ipv4` (up to 32 extra public addresses, not the main one), `ipv6`, `ptr` (the reverse DNS
name every address must point back to; empty in the wizard means the host name) and `mx` (the name used in MX records;
empty means the host name). Any other key is the provider's own detail and is kept with the server (shown under
**Hosting** on the server). A provider used by servers can't be deleted; switch it off instead, and the wizard stops
offering it. Changes are audit-logged (`platform.provider_created/changed/deleted`).

SampMail starts with Hetzner, DigitalOcean, Vultr, AWS (EC2), OVHcloud, E2E Networks and "Own hardware or data
centre". Their regions and port 25 policies are starting values only: check them against each provider's own pages before
launch and from time to time, since providers change them.

How the answers are used: the plan's DNS rows put the PTR name on every address (main and additional) and add an A record
for the PTR and MX names when they differ from the host name; the review adds notes for a provider that blocks or
opens port 25 on request, and for additional addresses (add them to an IP pool and warm them up). **Run checks** then
checks reverse DNS for each address, that the PTR name points back to the main address, that the MX name resolves,
each address on the blocklists, and that each additional address is on one of the server's network interfaces (a
warning on AWS, where Elastic IPs sit behind NAT).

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
