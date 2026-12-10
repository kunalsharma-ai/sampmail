# Sampledge products on SampMail Core

<!-- Generated from services/core-api/src/mailer/sampledge.catalogue.ts by `npm run docs:sampledge -w @sampmail/core-api`. Don't edit by hand. -->

Every Sampledge product sends its email through SampMail Core as its own module: its own sender, limits, API keys, templates and webhook. Products don't share databases with Core; they call one HTTP API.

| Product | Sends | Templates | Guide |
|---|---|---|---|
| Samptrek | Project status updates, task assignments and completion reports. | 5 | [samptrek.md](samptrek.md) |
| SampleAudience | Supplier onboarding, feasibility requests and allocations. | 5 | [sampleaudience.md](sampleaudience.md) |
| Sampcode | QA reports, testing requests and technical alerts. | 5 | [sampcode.md](sampcode.md) |
| SampBidX | RFP notices, proposals and approved follow-ups. | 5 | [sampbidx.md](sampbidx.md) |
| SampForce | CRM notifications and meeting invitations. | 5 | [sampforce.md](sampforce.md) |
| SampCrew | Recruitment, onboarding and HR notifications. | 6 | [sampcrew.md](sampcrew.md) |
| Talk2Tax | Invoices, receipts and payment reminders. | 5 | [talk2tax.md](talk2tax.md) |
| Sampledge Connect | Mentions and unread-message digests for internal chat. | 4 | [sampledge-connect.md](sampledge-connect.md) |
| MADP | Panellist onboarding and consent. | 5 | [madp.md](madp.md) |
| Supply360 | Survey invitations, reminders and batch scheduling notices. | 5 | [supply360.md](supply360.md) |
| Turn2Opinion | Account verification and panel onboarding. | 4 | [turn2opinion.md](turn2opinion.md) |
| MyFrequentRewards | Verification codes, reward credits and redemptions. | 5 | [myfrequentrewards.md](myfrequentrewards.md) |
| MyHealthOpinions (enhanced privacy) | Healthcare panel mail, with message bodies erased after sending. | 4 | [myhealthopinions.md](myhealthopinions.md) |

The MyFrequentRewards OTP pilot (`docs/pilots/myfrequentrewards-otp.md`) is an existing module; connect it with `ADOPT_MODULE=mfr-otp` so its own templates are kept and the reward templates are added.

## Connecting a product

**Transactional Emails → Sampledge products** in the web app, or `scripts/sampledge-setup.mjs` (each guide has the exact command). Connecting creates the module, adds the starter templates, creates a key (shown once) and, with a URL, a webhook. It needs an owner, admin or developer, and a verified sending domain.

API, for automation: `GET /v1/orgs/:org/sampledge` (products and their state), `GET /v1/orgs/:org/sampledge/:product/starters/:template`, `POST /v1/orgs/:org/sampledge/:product/connect`, `POST /v1/orgs/:org/sampledge/:product/templates/sync` with `{ "restore": ["template"] }`.

## Client libraries

| Language | Where | Needs |
|---|---|---|
| Node / TypeScript | `packages/sampmail-node` | Node 18+, no dependencies |
| PHP / Laravel | `packages/sampmail-php/src/SampMail.php` | PHP 7.4+, ext-curl, ext-json |
| Python | `packages/sampmail-python/sampmail.py` | Python 3.8+, standard library |

All three: send with a template or ready-made content, retry network and server errors safely, check a message's status, fall back to the product's old email route, and verify webhooks. When you don't pass an idempotency key they make the same one from recipient, template and variables, so a double submit doesn't send twice while a new code does. Each file also runs from the command line to test a key: `SAMPMAIL_API_URL=… SAMPMAIL_API_KEY=… php SampMail.php someone@example.com verify-email '{"name":"Anita","code":"482913","minutes":"10"}'`.

## Bulk mail and unsubscribing

Survey and study invitations go to many people, so mailbox providers expect a one-click unsubscribe. When a send has an `https://` value for the variable `unsubscribe_url` (or the `unsubscribe_url` field), SampMail adds `List-Unsubscribe` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click`. The product must accept a POST to that URL and stop mailing the person; it can also add them to SampMail's suppression list.

## Statuses

| Status | Meaning |
|---|---|
| `queued` | stored, waiting for the relay |
| `deferred` | the relay had a temporary problem; retrying |
| `accepted` | the relay took it. Not proof it reached the inbox |
| `bounced` / `complained` | reported later by the receiving server; the address is suppressed |
| `failed` | rejected permanently, or gave up after retries |
| `expired` | a code that couldn't go out in time; dropped on purpose |
| `suppressed` | not sent: the address is on the suppression list |

## Errors

| HTTP | `error` | Fall back? | What to do |
|---|---|---|---|
| 400 | `invalid_request`, `missing_variables` | no | fix the request; `fields` says which |
| 401 | `unauthenticated` | no | the key is wrong or revoked |
| 403 | `ip_not_allowed` | no | add the server's address to the key |
| 404 | `unknown_template` | no | check the template name |
| 429 | `rate_limited` | yes | the module reached its hourly or daily limit |
| 503 | `module_paused` | yes | an administrator paused sending |
| 5xx or no answer | | yes | SampMail is down or unreachable |

## Webhooks

With a webhook URL, SampMail POSTs each event as JSON: `{ event, message_id, to, template, status, at, data }`, where `event` is one of `message.accepted`, `message.deferred`, `message.failed`, `message.expired`, `message.suppressed`, `message.bounced`, `message.delayed`, `message.complained`. Answer with any 2xx; other answers are retried with backoff.

Always check the `SampMail-Signature` header against the raw body before trusting an event:

```ts
import { verifyWebhook } from "@sampmail/node";
const event = verifyWebhook(process.env.SAMPMAIL_WEBHOOK_SECRET!, rawBody, req.headers["sampmail-signature"]);
```

```php
$event = \SampMail\verify_webhook(getenv('SAMPMAIL_WEBHOOK_SECRET'), file_get_contents('php://input'), $_SERVER['HTTP_SAMPMAIL_SIGNATURE'] ?? null);
```

```python
event = verify_webhook(os.environ["SAMPMAIL_WEBHOOK_SECRET"], request.get_data(), request.headers.get("SampMail-Signature"))
```

## Keys

One module key per product and environment. Limit keys to the product's server addresses. To rotate: run the setup script again (it makes a new key), deploy it, then revoke the old key in Transactional Emails.
