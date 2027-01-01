# Port 25 on Stalwart

For Stalwart's own mailboxes. For mailboxes made in SampMail, see
[Receiving mail](docker-compose.md#receiving-mail-port-25); the check below works for both.

Other mail servers, such as Gmail's, deliver only to port 25. It has to accept mail for your own addresses from anyone,
without a sign-in. It must never let anyone sign in or send on to other domains.

## Check it

Copy `check-port25.py` to a machine outside the server if you can (many home connections block outgoing port 25), or run
it on the server itself. It needs only Python 3 and sends no mail.

```bash
python3 infrastructure/stalwart/check-port25.py MAIL_HOST support@yourdomain.com
```

It ends with "Safe", or lists what failed. **If a sign-in or relaying check fails, close port 25 first, then fix the
settings below and check again.** Outgoing mail isn't affected by closing it for incoming connections.

## Settings

Names and values are from Stalwart 1.3.2, where they are the defaults. Older versions name them differently.

| Stage | Setting | Value |
|---|---|---|
| AUTH | SASL mechanisms (`saslMechanisms`) | if `local_port != 25 && is_tls` then `[plain, login, oauthbearer, xoauth2]`, else `false` |
| AUTH | Require authentication (`require`) | `local_port != 25` |
| RCPT | Allow relaying (`allowRelaying`) | `!is_empty(authenticated_as)` |

- `local_port` is the port inside the container. Publish 25 as `25:25`; with another inside port these rules don't match.
- Publish port 25 on the Stalwart container, not through a stream in NGINX Proxy Manager: Stalwart needs the sender's
  real address for SPF and spam checks.
- Don't add address ranges, such as Docker's, that may relay without signing in.
- Docker publishes ports past `ufw`, so close or open port 25 in Stalwart's compose file or your provider's firewall.
- Recreating the Stalwart container interrupts mail for every app that uses it, for a few seconds. Make sure it joins
  the `samp-email` network again (see [Docker Compose](docker-compose.md), step 5).

## Before pointing a domain's MX here

Run the check with an address on that domain. The last line must say its mail is **accepted**, and every other address
people still use on the domain must exist here too: mail for the rest is refused for good. Then follow
[Moving a domain](move-a-domain.md).
