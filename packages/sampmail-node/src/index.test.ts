import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { defaultIdempotencyKey, SampMail, SampMailError, verifyWebhook } from "./index.ts";

type Call = { url: string; init: RequestInit };
function stub(answers: (Response | Error)[]) {
  const calls: Call[] = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const a = answers.shift()!;
    if (a instanceof Error) throw a;
    return a;
  }) as unknown as typeof fetch;
  return { calls, f };
}
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const KEY = "smk_test_1234567890";

test("send posts the template, stringified vars and a stable idempotency key", async () => {
  const s = stub([json(202, { id: "m1", status: "queued", duplicate: false })]);
  const mail = new SampMail({ apiUrl: "https://core.example/v1/", apiKey: KEY, fetch: s.f });
  const r = await mail.send({ to: "Anita@Example.com", template: "verify-email", vars: { code: "482913", minutes: 10 } });
  assert.equal(r.id, "m1");
  assert.equal(s.calls[0].url, "https://core.example/v1/send");
  assert.equal((s.calls[0].init.headers as Record<string, string>).authorization, `Bearer ${KEY}`);
  const body = JSON.parse(s.calls[0].init.body as string);
  assert.deepEqual(body.vars, { code: "482913", minutes: "10" });
  assert.equal(body.idempotency_key, defaultIdempotencyKey({ to: "anita@example.com", template: "verify-email", vars: { minutes: "10", code: "482913" } }));
  assert.notEqual(body.idempotency_key, defaultIdempotencyKey({ to: "anita@example.com", template: "verify-email", vars: { code: "111111", minutes: "10" } }));
});

test("network errors and 5xx are retried with the same key; 4xx are not", async () => {
  const s = stub([new Error("ECONNRESET"), json(502, {}), json(202, { id: "m2", status: "queued", duplicate: true })]);
  const mail = new SampMail({ apiUrl: "https://core.example", apiKey: KEY, fetch: s.f });
  assert.equal((await mail.send({ to: "a@b.co", template: "t1", idempotencyKey: "key-12345678" })).id, "m2");
  assert.equal(s.calls.length, 3);
  assert.ok(s.calls.every((c) => JSON.parse(c.init.body as string).idempotency_key === "key-12345678"));

  const s2 = stub([json(400, { error: "missing_variables", message: "The template needs: code.", fields: [{ field: "vars.code", problem: "Required by the template." }] })]);
  const err = await new SampMail({ apiUrl: "https://core.example", apiKey: KEY, fetch: s2.f }).send({ to: "a@b.co", template: "t1" }).catch((e) => e);
  assert.ok(err instanceof SampMailError);
  assert.equal(err.code, "missing_variables");
  assert.equal(err.canFallBack, false);
  assert.equal(s2.calls.length, 1);
});

test("sendOrFallBack uses the old route only when SampMail can't take the message", async () => {
  const paused = stub([json(503, { error: "module_paused", message: "Sending is paused." })]);
  const r = await new SampMail({ apiUrl: "https://c.example", apiKey: KEY, fetch: paused.f }).sendOrFallBack({ to: "a@b.co", template: "t" }, async () => "sent-the-old-way");
  assert.equal(r.via, "fallback");
  assert.equal(paused.calls.length, 1, "a paused module isn't retried");

  const bad = stub([json(401, { error: "unauthenticated", message: "Bad key." })]);
  await assert.rejects(new SampMail({ apiUrl: "https://c.example", apiKey: KEY, fetch: bad.f }).sendOrFallBack({ to: "a@b.co", template: "t" }, async () => "x"), /Bad key/);
});

test("verifyWebhook accepts SampMail's signature and rejects tampering and old requests", () => {
  const secret = "whsec_abc", body = JSON.stringify({ event: "message.accepted", message_id: "m1" }), t = 1_800_000_000;
  const sig = `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;
  assert.equal(verifyWebhook(secret, body, sig, 300, t * 1000).event, "message.accepted");
  assert.throws(() => verifyWebhook(secret, body.replace("m1", "m2"), sig, 300, t * 1000), /doesn't match/);
  assert.throws(() => verifyWebhook(secret, body, sig, 300, (t + 301) * 1000), /too old/);
  assert.throws(() => verifyWebhook(secret, body, undefined), /malformed/);
});
