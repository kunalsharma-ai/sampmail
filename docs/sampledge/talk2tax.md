# Talk2Tax on SampMail Core

<!-- Generated from services/core-api/src/mailer/sampledge.catalogue.ts by `npm run docs:sampledge -w @sampmail/core-api`. Don't edit by hand. -->

Talk2Tax sends: invoices, receipts and payment reminders.

| | |
|---|---|
| Repository | `kunalsharma-ai/SampTalk2Tax` |
| Module | `talk2tax` |
| Suggested sender | `billing@<talk2tax sending domain>`, shown as “Talk2Tax” |
| Default limits | 1,000 an hour, 10,000 a day (change them in Transactional Emails) |

## 1. Connect it (once)

In the web app: **Transactional Emails → Sampledge products → Talk2Tax → Connect**. Or from a terminal:

```bash
cd services/core-api
SAMPMAIL_API=https://core-api.yourdomain ADMIN_EMAIL=… ADMIN_PASSWORD=… ADMIN_MFA_CODE=123456 \
ORG=frequent-research PRODUCT=talk2tax FROM_EMAIL=billing@<talk2tax sending domain> \
KEY_ALLOWED_IPS=<Talk2Tax server IP>/32 WEBHOOK_URL=https://<talk2tax api>/sampmail/events \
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
| `invoice-issued` | message | Send a new invoice. | `amount`, `client_name`, `due_date`, `invoice_number`, `invoice_url` |
| `payment-received` | message | Confirm a payment with a receipt. | `amount`, `client_name`, `invoice_number`, `paid_on`, `receipt_url` |
| `payment-reminder` | message | Remind a client an invoice is overdue. | `amount`, `client_name`, `days_overdue`, `due_date`, `invoice_number`, `pay_url` |

Every variable is required: a send without one is refused with `missing_variables`. Values are escaped in HTML. Code emails are dropped, not sent late, if they can't go out within 5 minutes (change it with `expires_in`).

## 3. Send

**Node** (`packages/sampmail-node`, no dependencies):

```ts
import { SampMail } from "@sampmail/node";
const mail = new SampMail({ apiUrl: process.env.SAMPMAIL_API_URL!, apiKey: process.env.SAMPMAIL_API_KEY! });
await mail.send({ to: "someone@example.com", template: "invoice-issued", vars: {"amount":"₹59,000", "client_name":"Acme Foods", "due_date":"12 Dec 2026", "invoice_number":"T2T-2026-0042", "invoice_url":"https://talk2tax.example/invoice/42"} });
```

**PHP / Laravel** (`packages/sampmail-php/src/SampMail.php`, needs ext-curl):

```php
$mail = new \SampMail\Client(getenv('SAMPMAIL_API_URL'), getenv('SAMPMAIL_API_KEY'));
$mail->send('someone@example.com', ['template' => 'invoice-issued', 'vars' => ['amount' => '₹59,000', 'client_name' => 'Acme Foods', 'due_date' => '12 Dec 2026', 'invoice_number' => 'T2T-2026-0042', 'invoice_url' => 'https://talk2tax.example/invoice/42']]);
```

**Python** (`packages/sampmail-python/sampmail.py`, standard library only):

```python
mail = SampMail(os.environ["SAMPMAIL_API_URL"], os.environ["SAMPMAIL_API_KEY"])
mail.send("someone@example.com", template="invoice-issued", vars={"amount": "₹59,000", "client_name": "Acme Foods", "due_date": "12 Dec 2026", "invoice_number": "T2T-2026-0042", "invoice_url": "https://talk2tax.example/invoice/42"})
```

**Anything else** (HTTP):

```bash
curl -X POST "$SAMPMAIL_API_URL/v1/send" -H "Authorization: Bearer $SAMPMAIL_API_KEY" -H "Content-Type: application/json" \
  -d '{"to":"someone@example.com","template":"invoice-issued","vars":{"amount":"₹59,000","client_name":"Acme Foods","due_date":"12 Dec 2026","invoice_number":"T2T-2026-0042","invoice_url":"https://talk2tax.example/invoice/42"},"idempotency_key":"invoice-issued-<your record id>"}'
```

## 4. Roll out and roll back

1. Put the send behind a setting in Talk2Tax (for example `SAMPMAIL_ENABLED`), off by default.
2. Use `sendOrFallBack` (Node, PHP) or `send_or_fall_back` (Python) so that if SampMail is unreachable, paused or at its limit, Talk2Tax sends the old way and nothing is lost.
3. Turn it on for internal users first, check messages show `accepted` in Transactional Emails, then for everyone.
4. To roll back, turn the setting off. Pausing the module in SampMail has the same effect immediately: Talk2Tax falls back.

An address on the suppression list (hard bounce, spam complaint, unsubscribe) comes back as `suppressed`. That isn't an error and must not fall back: the address can't or doesn't want to receive mail.

See [the overview](README.md) for webhooks, statuses and error codes.
