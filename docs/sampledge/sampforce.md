# SampForce on SampMail Core

<!-- Generated from services/core-api/src/mailer/sampledge.catalogue.ts by `npm run docs:sampledge -w @sampmail/core-api`. Don't edit by hand. -->

SampForce sends: cRM notifications and meeting invitations.

| | |
|---|---|
| Repository | `kunalsharma-ai/SampForce` |
| Module | `sampforce` |
| Suggested sender | `crm@<sampforce sending domain>`, shown as “SampForce” |
| Default limits | 1,000 an hour, 10,000 a day (change them in Transactional Emails) |

## 1. Connect it (once)

In the web app: **Transactional Emails → Sampledge products → SampForce → Connect**. Or from a terminal:

```bash
cd services/core-api
SAMPMAIL_API=https://core-api.yourdomain ADMIN_EMAIL=… ADMIN_PASSWORD=… ADMIN_MFA_CODE=123456 \
ORG=frequent-research PRODUCT=sampforce FROM_EMAIL=crm@<sampforce sending domain> \
KEY_ALLOWED_IPS=<SampForce server IP>/32 WEBHOOK_URL=https://<sampforce api>/sampmail/events \
node scripts/sampledge-setup.mjs
```

The first run on a new domain prints the DNS records to publish (ownership, SPF, DKIM, DMARC); run it again once they're live. It prints the three settings below, once. Store them in the product's secret store, never in a repository.

| Setting | Meaning |
|---|---|
| `SAMPMAIL_API_URL` | Core API base URL |
| `SAMPMAIL_API_KEY` | the module key, `smk_…` |
| `SAMPMAIL_WEBHOOK_SECRET` | only with a webhook: checks that events really come from SampMail |

## 2. Templates

Connecting adds these templates. Edit them in the web app; **Restore** puts this version back.

| Template | Type | What it's for | Variables |
|---|---|---|---|
| `verify-email` | code | Confirm an email address at sign-up or sign-in with a one-time code. | `code`, `minutes`, `name` |
| `password-reset` | message | Let someone choose a new password. | `minutes`, `name`, `reset_url` |
| `lead-assigned` | message | A lead was assigned to someone. | `company`, `lead_name`, `lead_url`, `name` |
| `meeting-invitation` | message | Invite someone to a meeting. | `join_url`, `location`, `name`, `organiser`, `title`, `when` |
| `meeting-reminder` | message | Remind someone a meeting is coming up. | `join_url`, `name`, `title`, `when` |

Every variable is required: a send without one is refused with `missing_variables`. Values are escaped in HTML. Code emails are dropped, not sent late, if they can't go out within 5 minutes (change it with `expires_in`).

## 3. Send

**Node** (`packages/sampmail-node`, no dependencies):

```ts
import { SampMail } from "@sampmail/node";
const mail = new SampMail({ apiUrl: process.env.SAMPMAIL_API_URL!, apiKey: process.env.SAMPMAIL_API_KEY! });
await mail.send({ to: "someone@example.com", template: "lead-assigned", vars: {"company":"Frequent Research", "lead_name":"Priya Shah", "lead_url":"https://sampforce.example/lead/42", "name":"Anita"} });
```

**PHP / Laravel** (`packages/sampmail-php/src/SampMail.php`, needs ext-curl):

```php
$mail = new \SampMail\Client(getenv('SAMPMAIL_API_URL'), getenv('SAMPMAIL_API_KEY'));
$mail->send('someone@example.com', ['template' => 'lead-assigned', 'vars' => ['company' => 'Frequent Research', 'lead_name' => 'Priya Shah', 'lead_url' => 'https://sampforce.example/lead/42', 'name' => 'Anita']]);
```

**Python** (`packages/sampmail-python/sampmail.py`, standard library only):

```python
mail = SampMail(os.environ["SAMPMAIL_API_URL"], os.environ["SAMPMAIL_API_KEY"])
mail.send("someone@example.com", template="lead-assigned", vars={"company": "Frequent Research", "lead_name": "Priya Shah", "lead_url": "https://sampforce.example/lead/42", "name": "Anita"})
```

**Anything else** (HTTP):

```bash
curl -X POST "$SAMPMAIL_API_URL/v1/send" -H "Authorization: Bearer $SAMPMAIL_API_KEY" -H "Content-Type: application/json" \
  -d '{"to":"someone@example.com","template":"lead-assigned","vars":{"company":"Frequent Research","lead_name":"Priya Shah","lead_url":"https://sampforce.example/lead/42","name":"Anita"},"idempotency_key":"lead-assigned-<your record id>"}'
```

## 4. Roll out and roll back

1. Put the send behind a setting in SampForce (for example `SAMPMAIL_ENABLED`), off by default.
2. Use `sendOrFallBack` (Node, PHP) or `send_or_fall_back` (Python) so that if SampMail is unreachable, paused or at its limit, SampForce sends the old way and nothing is lost.
3. Turn it on for internal users first, check messages show `accepted` in Transactional Emails, then for everyone.
4. To roll back, turn the setting off. Pausing the module in SampMail has the same effect immediately: SampForce falls back.

An address on the suppression list (hard bounce, spam complaint, unsubscribe) comes back as `suppressed`. That isn't an error and must not fall back: the address can't or doesn't want to receive mail.

See [the overview](README.md) for webhooks, statuses and error codes.
