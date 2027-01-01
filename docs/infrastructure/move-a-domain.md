# Moving a domain's mail to SampMail with Stalwart

**With SampMail's own mail server** (the Docker Compose setup's default), skip steps 2 and 3: create the domain and
mailboxes only in SampMail, and make `WEB_HOST` the MX in step 6, after
[opening port 25](docker-compose.md#receiving-mail-port-25). The rest below is the same.

For a domain whose mailboxes are at another provider (the examples use Zoho) and should live in the Stalwart server that
SampMail uses. Nothing is deleted at the old provider, and mail keeps arriving there until step 6.

**Keep the MX records on the old provider until step 6.** If they point at Stalwart before the domain and its mailboxes
exist there, and port 25 is reachable, Stalwart refuses the mail for good (`550 Relay not allowed`, `550 Mailbox does
not exist`): senders don't try the next MX record after that, and the mail is lost.

1. **List what exists.** Every mailbox, alias, group and forwarding rule at the old provider, and each mailbox's size.
   Check that the Stalwart server has the disk space.
2. **Add the domain and mailboxes twice, with the same mailbox password**, because SampMail doesn't create Stalwart
   accounts yet:
   - in Stalwart: the domain, then a user account per mailbox, aliases and groups;
   - in SampMail: **Domains** (ownership proved), then **Email Accounts**.
   From then on, mail that your own apps send through Stalwart to this domain goes to the new mailboxes.
3. **Let SampMail copy mail in the background.** In Stalwart, create an account only for this, such as
   `sampmail-bg@yourdomain.com`, with a long password, the extra permission `impersonate` and no two-step sign-in. It can
   open every mailbox on the server, including other domains', so use it for nothing else. In SampMail, Super Admin →
   **Services**, switch webmail on and enter it as the background access user, with `%` as the separator.
4. **Allow IMAP at the old provider.** For Zoho: an administrator allows IMAP in the email policy, and each person
   switches on IMAP Access and creates an app password if they use two-step sign-in. Folders hidden from IMAP in Zoho's
   settings aren't copied. Zoho doesn't offer IMAP to newer Free plan accounts.
5. **First copy, while mail still arrives at the old provider.** In each mailbox: Mail settings → **Import from another
   server**. Zoho India uses `imappro.zoho.in` for paid organisations and `imap.zoho.in` otherwise, port 993, SSL/TLS;
   Zoho shows the right name in its own mail settings. Compare the counts under **Imports**. Trash, spam and messages
   over 50 MB aren't copied.
6. **Switch.** Run the [port 25 check](port-25.md) with an address on the domain. Once it passes, change the MX: make
   `MAIL_HOST` the only record, then send a test from Gmail. Leave no old MX record behind: some senders would still
   use it.
7. **Second copy, a day or two later.** Run the import again in each mailbox. It brings only what arrived at the old
   provider in the meantime and skips the rest.
8. **Clean up.** Move phones and mail apps to the new server. Remove the old provider from SPF once nothing sends
   through it. Keep the old account for a few weeks before closing it.

Contacts and calendars aren't part of the mail import: export them at the old provider (vCard and iCalendar files).

Tested with Stalwart 1.3.2: background access, the import and repeated imports. Zoho itself wasn't part of the test.
