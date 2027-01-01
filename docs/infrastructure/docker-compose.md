# SampMail with Docker Compose

One server, with NGINX Proxy Manager in front. SampMail has its own mailboxes and sends mail to other providers through
your existing Stalwart. The files are [`docker-compose.yml`](../../docker-compose.yml),
[`.env.example`](../../.env.example), [`infrastructure/gateway`](../../infrastructure/gateway) and
[`infrastructure/mail`](../../infrastructure/mail).

```
Browser ── 443 ──> NGINX Proxy Manager ──(publicweb)──> samp-email ──(samp-email)──> web, api ──> postgres
Mail apps ── 1993, 1465, 1587 ─────────────────────────> mail ── 465 ──> Stalwart ──> other providers
Other providers ── 25 (closed until you open it) ──────> mail
```

- `samp-email` is the only container on `publicweb`. Only `mail` publishes ports, and none of them are Stalwart's.
- The `samp-email` network is private. Containers on it can make outgoing connections (DNS checks, Razorpay, webhooks).
  It isn't Docker's `internal: true`, which would block those.
- Stalwart and its mailboxes stay as they are. A mailbox made in SampMail doesn't exist in Stalwart, and the other way round.
- Memory limits: gateway 256 MB, web 128 MB, API 2 GB, mail 2 GB, PostgreSQL 4 GB.

## Deploy

1. **Point one host name at the server** in DNS, for example `mail.yourdomain.com` (`WEB_HOST`). The web app and the API
   share it. Don't use one that NGINX Proxy Manager already serves something else on.
   Mail apps use this name too, so its DNS record must point straight at the server. If it points at another proxy in
   front (Cloudflare, or NGINX Proxy Manager on another machine), only the website gets through: set `MAIL_APP_HOST` in
   step 2 to a name that does point at this server and has a certificate in `MAIL_CERTS_DIR`. It can be `MAIL_HOST`:
   Stalwart and SampMail use different ports.

2. **Get the code and fill in the settings.** Compose stops and names the setting if one it can't start without is empty.
   ```bash
   git clone https://github.com/kunalsharma-ai/sampmail.git && cd sampmail
   cp .env.example .env && chmod 600 .env
   openssl rand -hex 32       # POSTGRES_PASSWORD
   openssl rand -base64 32    # SAMPMAIL_SECRET_KEY: keep a copy off this server
   nano .env
   ```
   Also set `MAIL_CERTS_DIR` to NGINX Proxy Manager's `letsencrypt` folder: see [Certificates](#certificates).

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
   docker compose ps            # all five become healthy
   ```

5. **Join Stalwart to the `samp-email` network.** Skip this if Stalwart runs on another server. Use your Stalwart container's name (`docker ps`) and your `MAIL_HOST`:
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

7. **Open TCP ports 1993, 1465 and 1587** in your provider's firewall (on AWS, the security group). Leave port 25 closed
   for now.

8. **Check it.** `https://WEB_HOST/health` answers `"ok":true`, and `https://WEB_HOST` opens SampMail. Create the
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

SampMail shows each domain the records to publish. It works them out from `.env`'s host names, so there is nothing to add:

| Record | Value | To change it |
|---|---|---|
| MX | The mail apps' name: `MAIL_APP_HOST`, or `WEB_HOST` if it isn't set | Add `MAIL_MX_HOSTS` to `.env`, comma-separated |
| SPF | `v=spf1 a mx a:MAIL_HOST ~all`: the domain's web server (`a`, for apps that send mail themselves), its mail servers and `MAIL_HOST` may send | Add `MAIL_SPF_INCLUDE` to `.env`: a domain to include, or a term such as `ip4:192.0.2.1` |
| DMARC | Asks for no reports | Set a report mailbox per domain in Super Admin → Organisations → the organisation → Domains |

A domain's SPF record doesn't have to look like the suggested one. The check looks up `a`, `mx`, `include:` and
addresses the way receivers do, and SampMail never suggests a bare IP address, so `v=spf1 a mx -all` passes when the domain's A or MX record points to the sending server.
Stalwart still sends the mail after the MX points at SampMail. If Stalwart is at another IP address, neither `mx` nor `a`
may cover it any more: add `a:MAIL_HOST` first.

Set `MAIL_SPF_INCLUDE` if Stalwart sends from an address other than the ones `MAIL_HOST` has in DNS, or if you add more
sending servers later. If a report mailbox is on another
domain, that domain must allow it in DNS; Super Admin shows the record.

## Other settings

`.env` asks only for what the server can't work out itself. Add one of these only to change its default:

| Setting | Default | When to change it |
|---|---|---|
| `SAMPMAIL_PRODUCT` | `core` | `cloud` for the paid product, with plans and billing |
| `SMTP_RELAY_PORT` | `465` (TLS) | `587` for STARTTLS |
| `MAIL_APP_HOST` | `WEB_HOST` | `WEB_HOST` points at another proxy, so mail apps need another name |
| `MAIL_IMAP_PORT`, `MAIL_SMTP_PORT`, `MAIL_STARTTLS_PORT` | `1993`, `1465`, `1587` | Another app uses one of these ports |
| `MAIL_PORT_25` | `127.0.0.1:20025` | See [Receiving mail](#receiving-mail-port-25) |
| `STALWART_UPSTREAM` | `samp-email-stalwart` | Stalwart has another name on the `samp-email` network |
| `MAIL_PROXY_PROTOCOL` | `off` | See [Stalwart's ports](#stalwarts-ports-through-the-gateway-optional) |
| `MAIL_CERTS_DIR` | `./certs` | NGINX Proxy Manager's `letsencrypt` folder |

Webmail, password reset emails, AI models and payment details are set in Super Admin. The remaining options are for the
server itself and are listed in
[`services/core-api/.env.example`](../../services/core-api/.env.example).

## Certificates

HTTPS certificates stay in NGINX Proxy Manager, which renews them. The mail server uses the same certificate: set
`MAIL_CERTS_DIR` to the folder on the server that NGINX Proxy Manager keeps as `/etc/letsencrypt`. Give the whole folder,
with `live` and `archive` inside, not a folder below it.

The mail server picks the certificate that covers the mail apps' name and looks for a renewed one every 5 minutes. Until it finds
one it uses a temporary certificate, mail apps show a warning, and Super Admin → Services says so.

## Mail apps and webmail

Create the mailbox in **Email Accounts**. Its password works straight away in webmail (`https://WEB_HOST` → My Email) and
in mail apps, with the whole email address as the user name. The server is `MAIL_APP_HOST`, or `WEB_HOST` if that isn't set:

| | Server | Port | Security |
|---|---|---|---|
| Incoming (IMAP) | `MAIL_APP_HOST` | 1993 | SSL/TLS |
| Outgoing (SMTP) | `MAIL_APP_HOST` | 1465 | SSL/TLS |
| Outgoing, if the app can't use 1465 | `MAIL_APP_HOST` | 1587 | STARTTLS |

**Email Accounts → Mail apps** gives setup files with these values. POP3 isn't offered.

Webmail uses SampMail's own mail server by itself. If Super Admin → Services still has Stalwart's address from an earlier
version, it's ignored. To go on using Stalwart for webmail, choose **Another mail server** there and save.

## Receiving mail (port 25)

Other providers deliver only to port 25, so mail from outside arrives once all of these are done, in this order:

1. **Port 25 on this server must be free.** If Stalwart uses it on the same address, one of the two needs a second IP address.
2. Create every mailbox and alias the domain uses. Mail for an address that doesn't exist here is refused for good.
3. Make sure the domain's SPF record still covers Stalwart, for example with `a:MAIL_HOST`. It does already when its A or
   MX record points to the same IP address as `MAIL_HOST`.
4. Set `MAIL_PORT_25=25` in `.env` (or `MAIL_PORT_25=203.0.113.7:25` for one address), run `docker compose up -d`, and
   open port 25 in your provider's firewall.
5. Check it from a machine outside the server. It must end with "Safe", and the address on your domain must be accepted:
   ```bash
   python3 infrastructure/stalwart/check-port25.py MAIL_APP_HOST support@yourdomain.com
   ```
6. Make `MAIL_APP_HOST` (or `WEB_HOST`) the domain's only MX record, then send a test from Gmail.

**Until step 6, keep the domain's MX on the old provider**, even if SampMail's DNS check suggests the new one. Nobody can
sign in on port 25 or send through it to other domains, and the spam filter checks everything that arrives there.

Between SampMail mailboxes, mail is delivered directly and needs none of this. As soon as a domain is verified, SampMail's
mail server treats it as its own: mail from one SampMail mailbox to an address on that domain that exists only at the old
provider is refused.

## Sending mail

Mail to other providers leaves through Stalwart (`MAIL_HOST`), signed with the domain's DKIM key from SampMail. Port 25
isn't used for sending. If Stalwart has the same domain too, it delivers that domain's mail to its own mailboxes.

## Stalwart's ports through the gateway (optional)

Nothing has to change here. The gateway can also carry Stalwart's own ports (465, 587, 993, 995), for Streams in NGINX Proxy Manager. TLS passes through to Stalwart, so leave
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

## What works

| Feature | State |
|---|---|
| Mailboxes, aliases, passwords, quotas made in SampMail | Work at once, in webmail and mail apps |
| Rules, automatic replies, send later, snooze | Work |
| Spam filtering and threat protection | On for all incoming mail. No virus scanner is included; risky attachments are still held |
| Moving existing mail in from another provider | Works: each mailbox → Mail settings → Import from another server |
| Mail from other providers, bounce reports, shared inboxes | Need [port 25](#receiving-mail-port-25) and the domain's MX |
| Mail already in Stalwart | Stays in Stalwart. Import it like mail from any other provider |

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

The database is in `./db`, all mail is in `./mail/messages`, and SampMail's backups are in `./mailbox`: never delete or
commit them, and back up `./mail` yourself. `docker compose down` can't remove the network while
Stalwart is on it, which is harmless.
