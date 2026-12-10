# MyHealthOpinions on SampMail Core

<!-- Generated from services/core-api/src/mailer/sampledge.catalogue.ts by `npm run docs:sampledge -w @sampmail/core-api`. Don't edit by hand. -->

MyHealthOpinions sends: healthcare panel mail, with message bodies erased after sending.

| | |
|---|---|
| Repository | `kunalsharma-ai/MHO` |
| Module | `myhealthopinions` |
| Suggested sender | `panel@<myhealthopinions sending domain>`, shown as “MyHealthOpinions” |
| Default limits | 2,000 an hour, 20,000 a day (change them in Transactional Emails) |
| Privacy | **Enhanced.** Message bodies are erased as soon as each message is finished. Templates never name a condition, study topic or answer, because subjects and previews are visible to anyone who sees the inbox. Keep it that way when editing them. |

## 1. Connect it (once)

In the web app: **Transactional Emails → Sampledge products → MyHealthOpinions → Connect**. Or from a terminal:

```bash
cd services/core-api
SAMPMAIL_API=https://core-api.yourdomain ADMIN_EMAIL=… ADMIN_PASSWORD=… ADMIN_MFA_CODE=123456 \
ORG=frequent-research PRODUCT=myhealthopinions FROM_EMAIL=panel@<myhealthopinions sending domain> \
KEY_ALLOWED_IPS=<MyHealthOpinions server IP>/32 WEBHOOK_URL=https://<myhealthopinions api>/sampmail/events \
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
| `study-invitation` | message | Invite a panellist to a study, without naming its topic. | `minutes`, `name`, `reward`, `study_url`, `unsubscribe_url` |
| `reward-credited` | message | A reward was added after a study. | `name`, `reward`, `rewards_url` |

Every variable is required: a send without one is refused with `missing_variables`. Values are escaped in HTML. Code emails are dropped, not sent late, if they can't go out within 5 minutes (change it with `expires_in`).

## 3. Send

**Node** (`packages/sampmail-node`, no dependencies):

```ts
import { SampMail } from "@sampmail/node";
const mail = new SampMail({ apiUrl: process.env.SAMPMAIL_API_URL!, apiKey: process.env.SAMPMAIL_API_KEY! });
await mail.send({ to: "someone@example.com", template: "study-invitation", vars: {"minutes":"10", "name":"Anita", "reward":"₹150", "study_url":"https://myhealthopinions.example/study/42", "unsubscribe_url":"https://myhealthopinions.example/unsubscribe/42"} });
```

**PHP / Laravel** (`packages/sampmail-php/src/SampMail.php`, needs ext-curl):

```php
$mail = new \SampMail\Client(getenv('SAMPMAIL_API_URL'), getenv('SAMPMAIL_API_KEY'));
$mail->send('someone@example.com', ['template' => 'study-invitation', 'vars' => ['minutes' => '10', 'name' => 'Anita', 'reward' => '₹150', 'study_url' => 'https://myhealthopinions.example/study/42', 'unsubscribe_url' => 'https://myhealthopinions.example/unsubscribe/42']]);
```

**Python** (`packages/sampmail-python/sampmail.py`, standard library only):

```python
mail = SampMail(os.environ["SAMPMAIL_API_URL"], os.environ["SAMPMAIL_API_KEY"])
mail.send("someone@example.com", template="study-invitation", vars={"minutes": "10", "name": "Anita", "reward": "₹150", "study_url": "https://myhealthopinions.example/study/42", "unsubscribe_url": "https://myhealthopinions.example/unsubscribe/42"})
```

**Anything else** (HTTP):

```bash
curl -X POST "$SAMPMAIL_API_URL/v1/send" -H "Authorization: Bearer $SAMPMAIL_API_KEY" -H "Content-Type: application/json" \
  -d '{"to":"someone@example.com","template":"study-invitation","vars":{"minutes":"10","name":"Anita","reward":"₹150","study_url":"https://myhealthopinions.example/study/42","unsubscribe_url":"https://myhealthopinions.example/unsubscribe/42"},"idempotency_key":"study-invitation-<your record id>"}'
```

## 4. Roll out and roll back

1. Put the send behind a setting in MyHealthOpinions (for example `SAMPMAIL_ENABLED`), off by default.
2. Use `sendOrFallBack` (Node, PHP) or `send_or_fall_back` (Python) so that if SampMail is unreachable, paused or at its limit, MyHealthOpinions sends the old way and nothing is lost.
3. Turn it on for internal users first, check messages show `accepted` in Transactional Emails, then for everyone.
4. To roll back, turn the setting off. Pausing the module in SampMail has the same effect immediately: MyHealthOpinions falls back.

An address on the suppression list (hard bounce, spam complaint, unsubscribe) comes back as `suppressed`. That isn't an error and must not fall back: the address can't or doesn't want to receive mail.

See [the overview](README.md) for webhooks, statuses and error codes.
