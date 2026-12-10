# SampMail AI model servers

SampMail's AI talks to **its own** model servers, never to a hosted AI service (the API refuses those addresses, both
in its settings and in Super Admin). Every server speaks the OpenAI-compatible API that [vLLM](https://docs.vllm.ai/)
serves, so the hosting team runs vLLM on SampMail's GPU servers and points SampMail at it.

## Three kinds of model
| Kind | Used for | Needed? |
|---|---|---|
| Chat ("writing") | Writing help, suggested replies, summaries, translation, reading documents, AI employees, AI Studio apps, evaluation | Yes, for any AI |
| Embedding ("search by meaning") | Knowledge base search that understands meaning and other languages ("paisa wapas kab milega" finds "Refunds") | Optional: without it, search uses words only |
| Vision ("pictures") | Reading photos and scans (receipts, forms, screenshots) in Documents, shared inbox attachments and AI Studio | Optional: without it, pictures are refused with a clear message |

## Connecting models
Either set them in the API's environment, or add them in **Super Admin → AI models** (platform team, with MFA). Models
added in Super Admin can be switched on and off, made the default for their kind, checked ("does the server answer and
serve this model?") and evaluated, without restarting the API. Their API keys are stored encrypted with
`SAMPMAIL_SECRET_KEY` and never shown again.

| Setting | Example | Notes |
|---|---|---|
| `AI_BASE_URL` | `http://gpu1.internal:8000/v1` | Chat model server. Private network only; don't expose vLLM to the internet. |
| `AI_MODEL` | `qwen2.5-14b-instruct` | vLLM's `--served-model-name`. |
| `AI_API_KEY` | (random) | vLLM's `--api-key`; recommended even on a private network. |
| `AI_EMBEDDING_MODEL` | `bge-m3` | Optional. Served on `AI_EMBEDDING_BASE_URL` (defaults to `AI_BASE_URL`), key `AI_EMBEDDING_API_KEY` (defaults to `AI_API_KEY`). |
| `AI_VISION_MODEL` | `qwen2.5-vl-7b-instruct` | Optional. `AI_VISION_BASE_URL` / `AI_VISION_API_KEY` as above. |
| `AI_TIMEOUT_MS` | `60000` | Requests slower than this fail with a clear message. |
| `AI_MONTHLY_REQUESTS_PER_ORG` | `2000` | Per organisation per month. Indexing and searching by meaning aren't counted. |

Which model does the work: the one an AI Studio app or AI employee chose (if still on), else the Super Admin default
for that kind, else the environment settings.

## Running vLLM (outline)
```
# Chat
vllm serve <instruct-model> --served-model-name qwen2.5-14b-instruct --api-key "$AI_API_KEY" --host 0.0.0.0 --port 8000 --max-model-len 16384
# Embeddings (multilingual, so Hindi and Hinglish questions find English articles)
vllm serve BAAI/bge-m3 --task embed --served-model-name bge-m3 --api-key "$AI_API_KEY" --port 8001
# Pictures
vllm serve <vision-model> --served-model-name qwen2.5-vl-7b-instruct --api-key "$AI_API_KEY" --port 8002 --limit-mm-per-prompt image=4
```
- Choose instruction-tuned models whose licences allow commercial use and that work well in English and Indian
  languages; size them to the GPUs that are bought (still an open decision). SampMail sends up to about 6,000 words of
  context and asks for at most 2,000 tokens back.
- SampMail asks for JSON answers with vLLM's structured output (`response_format` with a JSON schema) for translation,
  documents, AI employees and AI Studio fields. Recent vLLM versions support this out of the box.
- Put vLLM behind the private network or a firewall that only lets the SampMail API servers in.
- Check it answers: `curl -H "Authorization: Bearer $AI_API_KEY" $AI_BASE_URL/models`, or press **Check** in Super Admin.

## Search by meaning and pgvector
Knowledge base articles are split into passages, and a background worker on each API server turns them into vectors
with the embedding model (again whenever an article changes or the embedding model is switched). Searches blend word
matches (PostgreSQL full-text search) with meaning matches.

Install the [pgvector](https://github.com/pgvector/pgvector) extension on the database server (Debian/Ubuntu:
`apt install postgresql-16-pgvector`; Docker: `pgvector/pgvector:pg16`) before the API first migrates, and the
migration enables it. Without pgvector SampMail compares vectors in plain SQL: the same results, just slower for very
large knowledge bases.

## Evaluating a model before switching
Super Admin → AI models → Evaluation runs a test suite against any model and shows the score, speed and every answer:
- **SampMail writing and translation** (chat): writing from notes keeping the facts, ignoring instructions hidden in
  emails, subject lines, summaries, Hindi and Spanish translation keeping `{{placeholders}}`, invoice fields as JSON.
- **Knowledge search by meaning** (embedding): questions in English, Hindi and Hinglish must land closer to the passage
  that answers them than to an unrelated one.
- The platform team can add their own suites (prompts plus checks such as contains, doesn't contain, is JSON, written
  in Devanagari, at most N lines). Evaluations aren't charged to any organisation.

## Testing without GPUs
`services/core-api/test/ai-stub.ts` stands in for all three kinds of model server in tests (run it on its own with
`node dist/test/ai-stub.js 8790` for browser tests); `apps/cloud-web/e2e/ai-stub.mjs` is the older chat-only stand-in.
They give fixed answers: they are **not language models** and say nothing about writing quality. They check SampMail's
side: what is sent, the JSON shapes, retries, refusals and the screens. Quality can only be judged once real models run
on SampMail's servers, using the evaluation above.
