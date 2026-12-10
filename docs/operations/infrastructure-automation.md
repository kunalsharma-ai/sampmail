# Infrastructure automation

Mail Servers → **SampMail platform** → **Infrastructure** has four parts. Everything here needs the
`platform.infrastructure` permission (Super Admin or Infrastructure Admin) with MFA. The API is under `/v1/platform/infra`.

## Cloud machines (multi-cloud)

- Connect **Hetzner Cloud**, **DigitalOcean** or **Vultr** with an API token that has read and write access. SampMail
  checks the token by listing the provider's regions before it saves anything, and it rejects an unknown region.
  Tokens are encrypted with `SAMPMAIL_SECRET_KEY` and are never returned.
- **New machine** asks the provider for a server. cloud-init only adds SampMail's own SSH key, made for that machine,
  and sets the host name. The cloud worker runs every 20 seconds. Once the machine has an address, the worker sets its
  reverse DNS (Hetzner and Vultr through their API; DigitalOcean takes it from the droplet name). It then registers the
  machine as a SampMail mail server and adds its address to the chosen IP pool.
- Next, publish the A record. Then run the checks and deploy as with any server. With **Check and deploy by itself**,
  the worker runs the checks every 10 minutes and deploys once they pass. It never deploys past a failed check, and after 6 hours without passing checks it stops and leaves a note for a person.
- **Port 25:** all three providers block outgoing port 25 on new accounts. Ask the provider to lift the block, then
  switch on *Port 25 unblocked*. The server checks also test port 25 from the machine.
- Deleting a machine deletes it at the provider and removes its mail server from SampMail.

## Auto-scaling

A policy watches one lane: a platform IP pool, or all app, campaign or sending servers. Every minute it compares two
figures. The first is the mail handed over in the last hour, plus mail waiting longer than the backlog limit. The
second is the planned capacity of the lane's deployed servers (each server's emails-per-day ÷ 24).

- **Above the scale-up level** (default 75%), or below the minimum number of servers: it adds a machine in the policy's
  cloud account. The host name comes from the pattern (`mta{n}.mail.example.com`), and the machine is set to check and
  deploy by itself.
- **Below the scale-down level** (default 25%): it picks a server that this policy added (never one a person added) and
  marks it as draining. A draining server gets no new mail. After 10 quiet minutes it is deleted at the provider.
- Machines on their way count as capacity, and a cool-down (default 30 minutes) follows each change. So one spike
  orders one machine, not five.
- In **Recommend** mode (the default), each decision waits under *Waiting for your approval*. Nothing is bought or
  deleted until someone approves it. In **Automatic** mode it acts by itself. Every step goes into the audit log.

## Self-healing

After each health check of a server with self-healing on (the default), SampMail plans fixes from what the check
found. It carries them out over the server's SSH key, runs the health check again, and records whether each fix held:

| Problem | Fix | Limit |
| --- | --- | --- |
| postfix, dovecot, rspamd, redis-server or clamav-daemon stopped | `systemctl restart <service>` | 3 times in 6 hours |
| Postfix queue over 5,000 | `postqueue -f` | once an hour |
| Under 10% disk free | vacuum the journal, `apt-get clean`, remove stale Rspamd temp files | every 6 hours |
| TLS certificate within 14 days of expiry (Let's Encrypt) | `certbot renew` and reload Postfix/Dovecot | once a day |
| No answer on SSH or any mail port | pause its pool addresses and mark its relay down: mail goes through the other servers | until it answers, then put back |

Past a limit, or if a fix didn't hold, it stops. It writes `healing.escalated` to the audit log and emails the
addresses in `PLATFORM_ADMIN_EMAILS`, at most once every 6 hours for each problem. Only commands from this table are
ever run. Self-healing can be turned off for each server, and then problems are only reported.

## Digital twin

A model of the platform's sending servers, built from SampMail's own records. Lanes are the platform pools plus
*shared* (mail with no pool, which every sending server can carry). Each server's capacity is split evenly over the
lanes it serves. Demand is each lane's busiest hour in the last 7 days. A pool with no servers falls back to shared
sending, as the router does. Servers that self-healing took out of sending count for nothing.

The screen shows today's load and the **single points of failure**: servers whose loss would push a lane over capacity
or out of its pool. It also runs what-if scenarios: servers failing, traffic ×0.5–5, addresses blocklisted, or a server
added to a pool. The twin only does arithmetic on a copy of the records. It never touches a server.

## Testing

- Unit: `test/unit/infra.test.ts` (scaling decisions, healing plans and limits, twin scenarios).
- End to end: `test/e2e/infra.test.ts` uses a stand-in for Hetzner Cloud's API, because a test can't buy machines.
  Restarts run over real SSH to a private sshd, with a stand-in `systemctl` on its PATH. Needs root and sshd.
- Browser: `apps/cloud-web/e2e/live-infra.mjs` runs against a local API that has
  `PLATFORM_ADMIN_EMAILS=infra-admin@fr.example`.
- Not tested here: real provider accounts. Before relying on auto-scaling, create one machine by hand in each account
  you connect.
