# Samptrek on SampMail Core

<!-- Generated from services/core-api/src/mailer/sampledge.catalogue.ts by `npm run docs:sampledge -w @sampmail/core-api`. Don't edit by hand. -->

Samptrek sends: project status updates, task assignments and completion reports.

| | |
|---|---|
| Repository | `kunalsharma-ai/SampTrek` |
| Module | `samptrek` |
| Suggested sender | `projects@<samptrek sending domain>`, shown as “Samptrek” |
| Default limits | 2,000 an hour, 20,000 a day (change them in Transactional Emails) |

## 1. Connect it (once)

In the web app: **Transactional Emails → Sampledge products → Samptrek → Connect**. Or from a terminal:

```bash
cd services/core-api
SAMPMAIL_API=https://core-api.yourdomain ADMIN_EMAIL=… ADMIN_PASSWORD=… ADMIN_MFA_CODE=123456 \
ORG=frequent-research PRODUCT=samptrek FROM_EMAIL=projects@<samptrek sending domain> \
KEY_ALLOWED_IPS=<Samptrek server IP>/32 WEBHOOK_URL=https://<samptrek api>/sampmail/events \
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
| `project-status` | message | A project's status changed. | `name`, `project_name`, `project_url`, `status`, `summary` |
| `task-assigned` | message | Someone was given a task. | `assigned_by`, `due_date`, `name`, `project_name`, `task_title`, `task_url` |
| `project-completed` | message | A project finished, with its report. | `completed_on`, `completes`, `name`, `project_name`, `report_url` |

Every variable is required: a send without one is refused with `missing_variables`. Values are escaped in HTML. Code emails are dropped, not sent late, if they can't go out within 5 minutes (change it with `expires_in`).

## 3. Send

**Node** (`packages/sampmail-node`, no dependencies):

```ts
import { SampMail } from "@sampmail/node";
const mail = new SampMail({ apiUrl: process.env.SAMPMAIL_API_URL!, apiKey: process.env.SAMPMAIL_API_KEY! });
await mail.send({ to: "someone@example.com", template: "project-status", vars: {"name":"Anita", "project_name":"Brand Health W3", "project_url":"https://samptrek.example/project/42", "status":"In field", "summary":"Fieldwork started on time."} });
```

**PHP / Laravel** (`packages/sampmail-php/src/SampMail.php`, needs ext-curl):

```php
$mail = new \SampMail\Client(getenv('SAMPMAIL_API_URL'), getenv('SAMPMAIL_API_KEY'));
$mail->send('someone@example.com', ['template' => 'project-status', 'vars' => ['name' => 'Anita', 'project_name' => 'Brand Health W3', 'project_url' => 'https://samptrek.example/project/42', 'status' => 'In field', 'summary' => 'Fieldwork started on time.']]);
```

**Python** (`packages/sampmail-python/sampmail.py`, standard library only):

```python
mail = SampMail(os.environ["SAMPMAIL_API_URL"], os.environ["SAMPMAIL_API_KEY"])
mail.send("someone@example.com", template="project-status", vars={"name": "Anita", "project_name": "Brand Health W3", "project_url": "https://samptrek.example/project/42", "status": "In field", "summary": "Fieldwork started on time."})
```

**Anything else** (HTTP):

```bash
curl -X POST "$SAMPMAIL_API_URL/v1/send" -H "Authorization: Bearer $SAMPMAIL_API_KEY" -H "Content-Type: application/json" \
  -d '{"to":"someone@example.com","template":"project-status","vars":{"name":"Anita","project_name":"Brand Health W3","project_url":"https://samptrek.example/project/42","status":"In field","summary":"Fieldwork started on time."},"idempotency_key":"project-status-<your record id>"}'
```

## 4. Roll out and roll back

1. Put the send behind a setting in Samptrek (for example `SAMPMAIL_ENABLED`), off by default.
2. Use `sendOrFallBack` (Node, PHP) or `send_or_fall_back` (Python) so that if SampMail is unreachable, paused or at its limit, Samptrek sends the old way and nothing is lost.
3. Turn it on for internal users first, check messages show `accepted` in Transactional Emails, then for everyone.
4. To roll back, turn the setting off. Pausing the module in SampMail has the same effect immediately: Samptrek falls back.

An address on the suppression list (hard bounce, spam complaint, unsubscribe) comes back as `suppressed`. That isn't an error and must not fall back: the address can't or doesn't want to receive mail.

See [the overview](README.md) for webhooks, statuses and error codes.
