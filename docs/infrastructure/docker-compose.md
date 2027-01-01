# SampMail with Docker Compose

One server, with NGINX Proxy Manager in front and your existing Stalwart as the mail server. The files are
[`docker-compose.yml`](../../docker-compose.yml), [`.env.example`](../../.env.example) and
[`infrastructure/gateway`](../../infrastructure/gateway).

```
Browser ── 443 ──> NGINX Proxy Manager ──(publicweb)──> samp-email ──(samp-email)──> web, api
                                                                                      api ──> postgres
                                                                                      api ── 465 ──> Stalwart
```

- No service publishes a port. `samp-email` is the only container on `publicweb`.
- The `samp-email` network is private. Containers on it can make outgoing connections (DNS checks, Razorpay, webhooks).
  It isn't Docker's `internal: true`, which would block those.
- Nothing here uses port 25; Stalwart needs it to receive mail ([how to keep it safe](port-25.md)). SampMail hands outgoing mail to Stalwart on 465 or 587, signed in and encrypted.
- Memory limits: gateway 256 MB, web 128 MB, API 2 GB, PostgreSQL 4 GB.

## Deploy

1. **Point one host name at the server** in DNS, for example `mail.yourdomain.com` (`WEB_HOST`). The web app and the API
   share it. Don't use one that NGINX Proxy Manager already serves something else on.

2. **Get the code and fill in the settings.** Compose stops and names the setting if one it can't start without is empty.
   ```bash
   git clone https://github.com/kunalsharma-ai/sampmail.git && cd sampmail
   cp .env.example .env && chmod 600 .env
   openssl rand -hex 32       # POSTGRES_PASSWORD
   openssl rand -base64 32    # SAMPMAIL_SECRET_KEY: keep a copy off this server
   nano .env
   ```

3. **Create a Stalwart account for SampMail** (`SMTP_RELAY_USER`, `SMTP_RELAY_PASS`), for example
   `sampmail-relay@yourdomain.com`. SampMail sends as many addresses, so this one account must be allowed to send from
   addresses that aren't its own. Otherwise Stalwart answers `501 5.5.4 You are not allowed to send from this address`.
   In Stalwart's SMTP **AUTH stage** settings, change **Must match sender** (`mustMatchSender`) to:

   | If | Then |
   |---|---|
   | `authenticated_as == 'sampmail-relay@yourdomain.com'` | `false` |
   | else | `true` |

   Every other account can still only send as itself. These names are from Stalwart 1.3; older versions differ.

4. **Start SampMail.** This creates the `samp-email` network. `publicweb` must already exist.
   ```bash
   mkdir -p mailbox && sudo chown 1000:1000 mailbox   # backups folder; the API runs as user 1000
   docker compose up -d --build
   docker compose ps            # all four become healthy
   ```

5. **Join Stalwart to the `samp-email` network.** Use your Stalwart container's name (`docker ps`) and your `MAIL_HOST`:
   ```bash
   docker network connect --alias samp-email-stalwart --alias smtp.yourdomain.com samp-email email-email-1
   ```
   The second alias must equal `MAIL_HOST`, so the API reaches Stalwart directly and its certificate still matches.
   The command doesn't restart Stalwart. To keep it after Stalwart is recreated, add this to Stalwart's own compose file:
   ```yaml
   services:
     email:                     # the Stalwart service
       networks:
         default:               # keep the networks it already has
         samp-email: { aliases: [samp-email-stalwart, smtp.yourdomain.com] }
   networks:
     samp-email: { external: true }
   ```

6. **Add one Proxy Host in NGINX Proxy Manager** for `WEB_HOST`: scheme `http`, forward host `samp-email`, port `80`, your
   SSL certificate, Force SSL on, Cache Assets off. For the larger imports, add this under Advanced:
   ```
   client_max_body_size 64m;
   ```

7. **Check it.** `https://WEB_HOST/health` answers `"ok":true`, and `https://WEB_HOST` opens SampMail. Create the
   `PLATFORM_ADMIN_EMAILS` accounts there straight away, before you share the address, and turn on two-step sign-in in
   them: whoever registers with those emails can open Super Admin. Then add a domain, publish the DNS records it shows, and send a test email.

## One address for the web app and the API

The gateway sends `/v1`, `/dav`, `/.well-known`, `/health` and `/metrics` to the API and everything else to the web app.
After changing `WEB_HOST`, run `docker compose up -d`.

**If you started SampMail when it still had a separate `API_HOST`:**
1. Run `git pull`, delete the `API_HOST` line from `.env`, then run `docker compose up -d --build`.
2. In NGINX Proxy Manager, set the web address's Proxy Host as in step 6 above, and delete the API's Proxy Host.
3. Change anything outside SampMail that uses the old API address: applications, webhooks (Razorpay, WhatsApp, SMS),
   single sign-on and SCIM providers, phones syncing contacts.
4. If you've already sent campaigns, their unsubscribe links use the old address. Add a Redirection Host for it in NGINX
   Proxy Manager: forward to `WEB_HOST`, preserve path, code 308.

## DNS records for your domains

SampMail shows each domain the records to publish. It works them out from `MAIL_HOST`, so `.env` doesn't need them:

| Record | Value | To change it |
|---|---|---|
| MX | `MAIL_HOST` | Add `MAIL_MX_HOSTS` to `.env`, comma-separated |
| SPF | `v=spf1 a mx a:MAIL_HOST ~all`: the domain's web server (`a`, for apps that send mail themselves), its mail servers and `MAIL_HOST` may send | Add `MAIL_SPF_INCLUDE` to `.env`: a domain to include, or a term such as `ip4:192.0.2.1` |
| DMARC | Asks for no reports | Set a report mailbox per domain in Super Admin → Organisations → the organisation → Domains |

A domain's SPF record doesn't have to look like the suggested one. The check looks up `a`, `mx`, `include:` and
addresses the way receivers do, and SampMail never suggests a bare IP address, so `v=spf1 a mx -all` passes when the domain's A or MX record points to the sending server.

Set `MAIL_SPF_INCLUDE` if Stalwart sends from an address other than the ones `MAIL_HOST` has in DNS, or if you add more
sending servers later. If a report mailbox is on another
domain, that domain must allow it in DNS; Super Admin shows the record.

## Other settings

`.env` asks only for what the server can't work out itself. Add one of these only to change its default:

| Setting | Default | When to change it |
|---|---|---|
| `SAMPMAIL_PRODUCT` | `core` | `cloud` for the paid product, with plans and billing |
| `SMTP_RELAY_PORT` | `465` (TLS) | `587` for STARTTLS |
| `STALWART_UPSTREAM` | `samp-email-stalwart` | Stalwart has another name on the `samp-email` network |
| `MAIL_PROXY_PROTOCOL` | `off` | See "Mail apps" below |
| `MAIL_CERTS_DIR` | `./certs` | The certificate folder NGINX Proxy Manager and Stalwart share |

Webmail, password reset emails, AI models and payment details are set in Super Admin. The remaining options are for the
server itself and are listed in
[`services/core-api/.env.example`](../../services/core-api/.env.example).

## Certificates

HTTPS certificates stay in NGINX Proxy Manager. Stalwart keeps using the certificate folder it shares with NGINX Proxy
Manager. Set `MAIL_CERTS_DIR` to the same folder and the API gets it read-only at `/certs`. The API needs it only for
its own SMTP service for applications (`SMTP_SUBMISSION_PORT`, `SMTP_TLS_KEY_FILE`, `SMTP_TLS_CERT_FILE`), which is off
unless you set those. The API runs as user 1000, which must be able to read the key file.

## Mail apps (465, 587, 993, 995)

**To start with, change nothing:** Stalwart keeps publishing its own ports, as it does today.

The gateway can also carry these ports, for Streams in NGINX Proxy Manager. TLS passes through to Stalwart, so leave
the stream's SSL certificate empty. Two things to know before switching:

- **Port clash:** Stalwart must stop publishing 465, 587 and 993 before NGINX Proxy Manager can publish them. Mail apps
  are cut off in between.
- **Visitors' addresses:** through a plain stream, Stalwart sees every visitor as the gateway. After too many wrong
  passwords from one person, its automatic blocking would block everyone. Pass the real addresses on instead:
  1. In Stalwart add listeners on 10465 (SMTP, implicit TLS), 10587 (SMTP, STARTTLS), 10993 (IMAP, implicit TLS) and
     10995 (POP3, implicit TLS). On each, set **Override proxy networks** to the `samp-email` network's range
     (`docker network inspect samp-email`).
  2. Make NGINX Proxy Manager send the PROXY protocol (`proxy_protocol on;`) on these streams. This has to be added
     to its custom NGINX configuration, and it affects every stream that file covers.
  3. Set `MAIL_PROXY_PROTOCOL=on` in `.env`, run `docker compose up -d`, then add the four streams to `samp-email`.

### Automatic setup for Thunderbird

Thunderbird and some other apps (Evolution, KMail, FairEmail) look their servers up, so people type only an address and a
password. An app looks at `autoconfig.` plus the address's domain, then at `autoconfig.` plus the domain of its MX host. With
the MX host `mail.yourdomain.com`, one name covers every customer domain whose MX points there:

1. Set the mail app addresses in Super Admin → Services → Webmail.
2. In DNS, point `autoconfig.yourdomain.com` at this server.
3. In NGINX Proxy Manager, add a Proxy Host for it: scheme `http`, forward host `samp-email`, port `80`, with an SSL certificate.
4. Check: `https://autoconfig.yourdomain.com/mail/config-v1.1.xml` shows the servers.

The gateway answers only these setup files at that address.

## What works with Stalwart

| Feature | State |
|---|---|
| All sending (API, codes, campaigns, automations) | Works through Stalwart |
| Webmail for mailboxes that exist in Stalwart | Switch it on in Super Admin → Services; it suggests `MAIL_HOST` |
| Mailboxes and aliases created in SampMail | Not connected yet: create them in Stalwart too |
| Moving existing mail in from another provider | Works: see [Moving a domain](move-a-domain.md) |
| Bounce reports, shared inboxes | Not connected yet |
| Spam filtering | Stalwart's own |

## Day to day

```bash
git pull && docker compose up -d --build                                                  # update
docker compose logs -f api                                                                # logs
docker compose exec -T postgres pg_dump -U sampmail -Fc sampmail_core > sampmail.dump     # back up the database
docker compose down                                                                       # stop; data is kept
```

The server needs only Docker: npm runs inside the build. If the build fails with a network error such as `ETIMEDOUT`, run
the same command again: it keeps what it already downloaded. To add or update a package without npm on your machine, run
npm in a container, then commit `package.json` and `package-lock.json`:

```bash
docker run --rm -u "$(id -u):$(id -g)" -e HOME=/tmp -v "$PWD:/repo" -w /repo node:22-bookworm-slim \
  npm install -w @sampmail/core-api --package-lock-only PACKAGE_NAME
```

The database is in `./db` and SampMail's backups are in `./mailbox`: never delete or commit them. `docker compose down` can't remove the network while
Stalwart is on it, which is harmless.
