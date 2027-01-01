# Connecting Postfix and Dovecot to SampMail Core

For the hosting team. SampMail Core keeps mailboxes, aliases and domains in PostgreSQL and exposes four read-only
views. Postfix and Dovecot query those views directly, so a mailbox created in the web app works for IMAP and SMTP
straight away, and a suspended one stops at once.

| View | Used by | Columns |
|---|---|---|
| `mail_domains` | Postfix `virtual_mailbox_domains` | `domain` |
| `mail_users` | Dovecot passdb + userdb, Postfix `virtual_mailbox_maps` | `username`, `password` (`{SHA512-CRYPT}$6$rounds=100000$…`), `domain`, `local_part`, `maildir` (`domain/local/`), `quota_rule` (`*:storage=5120M`) |
| `mail_alias_map` | Postfix `virtual_alias_maps` | `address`, `destinations` (comma-separated) |
| `mail_sender_logins` | Postfix `smtpd_sender_login_maps` | `address`, `login` |
| `mail_shared_inboxes` | Postfix `virtual_mailbox_maps` + `transport_maps` | `address` |

Only active mailboxes on verified domains appear.

## 1. A read-only database user

Run once as a database superuser, after the API's migrations:

```sql
CREATE ROLE sampmail_mail LOGIN PASSWORD 'choose-a-long-password';
GRANT CONNECT ON DATABASE sampmail_core TO sampmail_mail;
GRANT USAGE ON SCHEMA public TO sampmail_mail;
GRANT SELECT ON mail_domains, mail_users, mail_alias_map, mail_sender_logins, mail_shared_inboxes TO sampmail_mail;
```

It can read these views and nothing else (no tables, no API keys, no DKIM keys).

## 2. Dovecot (tested)

`/etc/dovecot/dovecot-sql.conf.ext`:

```
driver = pgsql
connect = host=DB_HOST port=5432 dbname=sampmail_core user=sampmail_mail password=…
default_pass_scheme = SHA512-CRYPT
password_query = SELECT username AS user, password FROM mail_users WHERE username = '%u'
user_query = SELECT 'maildir:/var/vmail/' || maildir AS mail, 'vmail' AS uid, 'vmail' AS gid, quota_rule FROM mail_users WHERE username = '%u'
iterate_query = SELECT username AS user FROM mail_users
```

`conf.d/10-auth.conf`: `!include auth-sql.conf.ext` (and disable `auth-system`). Keep `disable_plaintext_auth = yes` and
TLS on 993.

The API's test suite starts a real Dovecot 2.3 against these views and checks that a new mailbox signs in over IMAP,
a wrong password is refused, a password reset takes effect, and a suspended mailbox is refused
(`services/core-api/test/e2e/mailboxes.test.ts`; skipped where Dovecot isn't installed, such as CI).

## 3. Postfix (not yet tested here)

`/etc/postfix/pgsql/domains.cf`:
```
hosts = DB_HOST
user = sampmail_mail
password = …
dbname = sampmail_core
query = SELECT domain FROM mail_domains WHERE domain = '%s'
```
`mailboxes.cf`: same connection, `query = SELECT maildir FROM mail_users WHERE username = '%s'`
`aliases.cf`: same connection, `query = SELECT destinations FROM mail_alias_map WHERE address = '%s'`
`sender-logins.cf`: same connection, `query = SELECT login FROM mail_sender_logins WHERE address = '%s'`

`main.cf`:
```
virtual_mailbox_domains = pgsql:/etc/postfix/pgsql/domains.cf
virtual_mailbox_maps    = pgsql:/etc/postfix/pgsql/mailboxes.cf
virtual_alias_maps      = pgsql:/etc/postfix/pgsql/aliases.cf
virtual_transport       = lmtp:unix:private/dovecot-lmtp
smtpd_sender_login_maps = pgsql:/etc/postfix/pgsql/sender-logins.cf
smtpd_sasl_type = dovecot
smtpd_sasl_path = private/auth
# on the 587 submission service:
#   -o smtpd_tls_security_level=encrypt -o smtpd_sasl_auth_enable=yes
#   -o smtpd_sender_restrictions=reject_sender_login_mismatch
#   -o smtpd_recipient_restrictions=permit_sasl_authenticated,reject
```

These queries are straightforward lookups on the views above, but Postfix itself hasn't been run against them in
this build environment. Please test them with `postmap -q`:

```
postmap -q anita@yourdomain.com pgsql:/etc/postfix/pgsql/mailboxes.cf     # → yourdomain.com/anita/
postmap -q support@yourdomain.com pgsql:/etc/postfix/pgsql/aliases.cf     # → anita@…,ravi@…
```

## 4. Tell the web app where people connect

Set on the API: `MAIL_IMAP_HOST=imap.yourdomain.com` and `MAIL_SMTP_HOST=smtp.yourdomain.com`. The Email Accounts
screen shows them under "Mail app settings", with IMAP 993 (SSL/TLS) and SMTP 587 (STARTTLS) unless `MAIL_IMAP_PORT`,
`MAIL_SMTP_PORT` or `MAIL_SMTP_TLS` say otherwise. Super Admin → Services → Webmail sets the same things.

## 5. Webmail

SampMail's "My Email" screen talks to the same servers people's mail apps use, signing in as the person. On the API set
`WEBMAIL_IMAP_HOST`/`WEBMAIL_SMTP_HOST` (and ports/TLS, see `services/core-api/.env.example`), ideally the private
addresses of Dovecot and Postfix submission. Dovecot needs the special-use folders (`Sent`, `Trash`, `Drafts`,
`auto = subscribe`) in its `namespace inbox`, as in the tested config used by `services/core-api/test/dovecot.ts`;
webmail creates Sent and Trash itself if they're missing. Postfix submission must allow the API's address to sign in
(the normal `smtpd_sasl_auth_enable` on 587 is enough) and use `mail_sender_logins` so a mailbox can only send as itself
and its aliases.

### Rules and automatic replies (Sieve)

Mail rules and automatic replies set in My Email are written to Dovecot as a Sieve script, over ManageSieve, signed in
as the person. Install Pigeonhole (`dovecot-sieve`, `dovecot-managesieved`), deliver mail to Dovecot over LMTP (or the
LDA) so the scripts run, and give every user a home directory for their scripts. Tested config
(`services/core-api/test/dovecot.ts`):

```
protocols = imap lmtp sieve
user_query = SELECT 'maildir:/var/vmail/' || maildir AS mail, '/var/vmail/home/' || maildir AS home, 'vmail' AS uid, 'vmail' AS gid, quota_rule FROM mail_users WHERE username = '%u'
protocol lmtp {
  mail_plugins = $mail_plugins sieve
}
plugin {
  sieve = file:~/sieve;active=~/.dovecot.sieve
}
service managesieve-login {
  inet_listener sieve {
    port = 4190
  }
}
submission_host = 127.0.0.1:587   # where Dovecot sends automatic replies and forwarded mail
```

On the API set `WEBMAIL_SIEVE_HOST` (and `WEBMAIL_SIEVE_PORT`, `WEBMAIL_SIEVE_TLS`, default `starttls`). ManageSieve uses
the same TLS certificate as IMAP. Forwarded mail and automatic replies leave through `submission_host`, so Postfix
there must relay for the Dovecot host and DKIM-sign as usual.

### Background access (master user)

Snoozed mail coming back, the copy of a scheduled message in Sent, and mail imports from another provider happen while the person is signed out, so the
API signs in to their mailbox as a Dovecot master user (`<address>*<master user>`). Tested config:

```
auth_master_user_separator = *
passdb {
  driver = passwd-file
  args = /etc/dovecot/master-users     # sampmail-bg:{SHA512-CRYPT}$6$…   (doveadm pw -s SHA512-CRYPT)
  master = yes
}
```

Put this passdb before the SQL one. On the API set `MAIL_MASTER_USER` and `MAIL_MASTER_PASSWORD`. Allow the master
login only from the API's address (`allow_nets` in the passwd-file's extra fields, e.g. `sampmail-bg:{…}::::::allow_nets=10.0.0.5`).
Suspended mailboxes still can't be reached, because the user lookup goes through `mail_users`.

Mail imports connect out from the API to people's old IMAP servers on port 993 (or 143 with STARTTLS), so allow that
outbound traffic from the API servers.

Scheduled messages leave through the same relay as module mail (`SMTP_RELAY_HOST`), DKIM-signed by the API with the
domain's key, from the mailbox's own address.

### Contacts and calendar sync (CardDAV / CalDAV)

The API serves CardDAV and CalDAV itself at `/dav/`. Route `/dav/` and `/.well-known/carddav`, `/.well-known/caldav` on
the public HTTPS host to the API (the web app's nginx or the load balancer), keeping the `Authorization` header and allowing
the WebDAV methods (PROPFIND, PROPPATCH, REPORT, MKCOL, MKCALENDAR). People enter that host name, their mailbox address
and mailbox password on their phone. Optional DNS for automatic setup: `_carddavs._tcp` and `_caldavs._tcp` SRV records
pointing at the host on 443.

### Legal hold and retention (tested)

Retention rules and eDiscovery search run through the master user above. Legal holds also need Dovecot to keep mail a
held person deletes. `mail_users` has a `lazy_expunge` column that is `Legal Hold` only for mailboxes on hold, so add it
to `user_query`, load the plugins, and make that folder read-only:

```
user_query = SELECT 'maildir:/var/vmail/' || maildir AS mail, '/var/vmail/home/' || maildir AS home, 'vmail' AS uid, 'vmail' AS gid, quota_rule, lazy_expunge FROM mail_users WHERE username = '%u'
mail_plugins = $mail_plugins acl lazy_expunge
plugin {
  acl = vfile:/etc/dovecot/global-acl
  # ACLs as the mailbox owner also when the API signs in as the master user.
  acl_user = %u
  lazy_expunge_only_last_instance = yes
}
```

`/etc/dovecot/global-acl` holds one line: `"Legal Hold" owner lr` (people can read the kept mail but not change or delete
it). The folder can't start with a dot on Maildir, which is why it's called `Legal Hold`. Notes:
- A hold applies to new IMAP sessions. A phone that stays connected picks it up when it reconnects.
- Releasing a hold leaves the `Legal Hold` folder in place. Remove it with `doveadm expunge -u <address> mailbox "Legal Hold" all`
  once your lawyers agree.
- Suspended mailboxes can't be searched (the user lookup refuses them). Restore one before searching it.

## Notes

- Deleting a mailbox in SampMail stops sign-in and delivery immediately. The stored mail under `/var/vmail/<domain>/<local>/`
  stays until you remove it, so it can be recovered or exported.
- Quotas are passed to Dovecot as `quota_rule`; enable the `quota` plugin for them to be enforced.
- `postmaster@` and `abuse@` can't be mailboxes, but can be aliases, and should be: mail providers expect them to reach a person.

## 6. Shared inboxes

Mail for a shared inbox address (support@…) isn't stored by Dovecot: Postfix hands it to the API, which threads it into
conversations the team answers in the web app. Replies leave through the normal relay, DKIM-signed for the inbox's
domain, with `Message-ID`/`In-Reply-To`/`References` so the customer's mail app threads them.

`/etc/postfix/pgsql/shared.cf` (same connection as above):
```
query = SELECT 'shared' FROM mail_shared_inboxes WHERE address = '%s'
```
`/etc/postfix/pgsql/shared-transport.cf`:
```
query = SELECT 'sampmail-shared:' FROM mail_shared_inboxes WHERE address = '%s'
```
`main.cf` (add to what's there):
```
virtual_mailbox_maps = pgsql:/etc/postfix/pgsql/mailboxes.cf, pgsql:/etc/postfix/pgsql/shared.cf
transport_maps       = pgsql:/etc/postfix/pgsql/shared-transport.cf
sampmail-shared_destination_recipient_limit = 1
```
`master.cf`:
```
sampmail-shared unix - n n - 10 pipe
  flags=Rq user=sampmail argv=/usr/local/bin/sampmail-shared ${recipient}
```
Install [`sampmail-shared`](../../infrastructure/ansible/roles/sampmail_hooks/files/sampmail-shared) as `/usr/local/bin/sampmail-shared` and create
`/etc/sampmail/relay.env` (owner `sampmail`, mode 0600):
```
SAMPMAIL_API_URL=https://core-api.internal
SAMPMAIL_RELAY_TOKEN=<the API's RELAY_INBOUND_TOKEN>
```
The script exits 75 (try again later) when the API is unreachable or answers anything unexpected, so Postfix keeps the
mail in its queue instead of bouncing it. The API accepts messages up to 40 MB and stores up to 25 MB of attachments;
it ignores a repeat of a message it already has (same `Message-ID`), so Postfix retries are safe.

Keep Rspamd in front: the API files mail marked `X-Spam: Yes` (or `X-Spam-Flag: YES`) under Spam instead of Open.

Check with:
```
postmap -q support@yourdomain.com pgsql:/etc/postfix/pgsql/shared-transport.cf   # → sampmail-shared:
```
The API side (threading, attachments, replies through a relay, the customer's answer coming back) is covered by
`services/core-api/test/e2e/inboxes.test.ts`; the Postfix side hasn't been run in this build environment.
