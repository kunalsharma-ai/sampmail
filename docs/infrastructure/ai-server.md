# SampMail AI model server

SampMail's AI Centre talks to **its own** model server, never to a hosted AI service (the API refuses those addresses at
start-up). The API speaks the OpenAI-compatible chat API that [vLLM](https://docs.vllm.ai/) serves, so the hosting
team runs vLLM on SampMail's GPU servers and points the API at it.

## What the API needs
| Setting | Example | Notes |
|---|---|---|
| `AI_BASE_URL` | `http://gpu1.internal:8000/v1` | Private network only; don't expose vLLM to the internet. |
| `AI_MODEL` | `qwen2.5-14b-instruct` | vLLM's `--served-model-name`. |
| `AI_API_KEY` | (random) | vLLM's `--api-key`; recommended even on a private network. |
| `AI_TIMEOUT_MS` | `60000` | Requests slower than this fail with a clear message. |
| `AI_MONTHLY_REQUESTS_PER_ORG` | `2000` | Per organisation per month. |

## Running vLLM (outline)
```
vllm serve <model> --served-model-name qwen2.5-14b-instruct --api-key "$AI_API_KEY" \
  --host 0.0.0.0 --port 8000 --max-model-len 16384
```
- Choose an instruction-tuned model whose licence allows commercial use and that writes well in English and Indian
  languages; size it to the GPUs that are bought (still an open decision). SampMail sends up to about 6,000 words of
  context and asks for at most 900 tokens back.
- Put vLLM behind the private network or a firewall that only lets the SampMail API servers in.
- Check it answers: `curl -H "Authorization: Bearer $AI_API_KEY" $AI_BASE_URL/models`.

## What isn't needed
The knowledge base is searched with PostgreSQL full-text search, so no embedding model or vector database is required.

## Testing without GPUs
`apps/cloud-web/e2e/ai-stub.mjs` and `services/core-api/test/ai-stub.ts` stand in for vLLM in tests: same API, fixed
answers. They check SampMail's side (what is sent, how answers are handled), not writing quality. Writing quality can
only be judged once the real model runs on SampMail's servers.
