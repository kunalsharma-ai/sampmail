# Sampledge Connect on SampMail Core

<!-- Generated from services/core-api/src/mailer/sampledge.catalogue.ts by `npm run docs:sampledge -w @sampmail/core-api`. Don't edit by hand. -->

Sampledge Connect sends: mentions and unread-message digests for internal chat.

| | |
|---|---|
| Repository | `kunalsharma-ai/Sampledge-Connect` |
| Module | `sampledge-connect` |
| Suggested sender | `connect@<sampledge-connect sending domain>`, shown as “Sampledge Connect” |
| Default limits | 2,000 an hour, 20,000 a day (change them in Transactional Emails) |

## 1. Connect it (once)

In the web app: **Transactional Emails → Sampledge products → Sampledge Connect → Connect**. Or from a terminal:

```bash
cd services/core-api
SAMPMAIL_API=https://core-api.yourdomain ADMIN_EMAIL=… ADMIN_PASSWORD=… ADMIN_MFA_CODE=123456 \
ORG=frequent-research PRODUCT=sampledge-connect FROM_EMAIL=connect@<sampledge-connect sending domain> \
KEY_ALLOWED_IPS=<Sampledge Connect server IP>/32 WEBHOOK_URL=https://<sampledge-connect api>/sampmail/events \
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
| `mention` | message | Someone was mentioned in a conversation. | `channel`, `excerpt`, `message_url`, `name`, `sender_name` |
| `unread-digest` | message | A summary of unread conversations. | `conversations_url`, `name`, `unread_count` |

Every variable is required: a send without one is refused with `missing_variables`. Values are escaped in HTML. Code emails are dropped, not sent late, if they can't go out within 5 minutes (change it with `expires_in`).

## 3. Send

**Node** (`packages/sampmail-node`, no dependencies):

```ts
import { SampMail } from "@sampmail/node";
const mail = new SampMail({ apiUrl: process.env.SAMPMAIL_API_URL!, apiKey: process.env.SAMPMAIL_API_KEY! });
await mail.send({ to: "someone@example.com", template: "mention", vars: {"channel":"#fieldwork", "excerpt":"Can you check the quota for Delhi?", "message_url":"https://sampledge-connect.example/message/42", "name":"Anita", "sender_name":"Kunal"} });
```

**PHP / Laravel** (`packages/sampmail-php/src/SampMail.php`, needs ext-curl):

```php
$mail = new \SampMail\Client(getenv('SAMPMAIL_API_URL'), getenv('SAMPMAIL_API_KEY'));
$mail->send('someone@example.com', ['template' => 'mention', 'vars' => ['channel' => '#fieldwork', 'excerpt' => 'Can you check the quota for Delhi?', 'message_url' => 'https://sampledge-connect.example/message/42', 'name' => 'Anita', 'sender_name' => 'Kunal']]);
```

**Python** (`packages/sampmail-python/sampmail.py`, standard library only):

```python
mail = SampMail(os.environ["SAMPMAIL_API_URL"], os.environ["SAMPMAIL_API_KEY"])
mail.send("someone@example.com", template="mention", vars={"channel": "#fieldwork", "excerpt": "Can you check the quota for Delhi?", "message_url": "https://sampledge-connect.example/message/42", "name": "Anita", "sender_name": "Kunal"})
```

**Anything else** (HTTP):

```bash
curl -X POST "$SAMPMAIL_API_URL/v1/send" -H "Authorization: Bearer $SAMPMAIL_API_KEY" -H "Content-Type: application/json" \
  -d '{"to":"someone@example.com","template":"mention","vars":{"channel":"#fieldwork","excerpt":"Can you check the quota for Delhi?","message_url":"https://sampledge-connect.example/message/42","name":"Anita","sender_name":"Kunal"},"idempotency_key":"mention-<your record id>"}'
```

## 4. Roll out and roll back

1. Put the send behind a setting in Sampledge Connect (for example `SAMPMAIL_ENABLED`), off by default.
2. Use `sendOrFallBack` (Node, PHP) or `send_or_fall_back` (Python) so that if SampMail is unreachable, paused or at its limit, Sampledge Connect sends the old way and nothing is lost.
3. Turn it on for internal users first, check messages show `accepted` in Transactional Emails, then for everyone.
4. To roll back, turn the setting off. Pausing the module in SampMail has the same effect immediately: Sampledge Connect falls back.

An address on the suppression list (hard bounce, spam complaint, unsubscribe) comes back as `suppressed`. That isn't an error and must not fall back: the address can't or doesn't want to receive mail.

See [the overview](README.md) for webhooks, statuses and error codes.
