import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { openApiDocs } from "../../src/common/openapi-docs.js";

test("the checked-in API reference matches the code (run npm run docs:openapi -w @sampmail/core-api)", async () => {
  const { json, md } = await openApiDocs();
  const dir = resolve(process.cwd(), "../../docs/api");
  assert.equal(readFileSync(resolve(dir, "openapi.json"), "utf8"), json, "docs/api/openapi.json is out of date");
  assert.equal(readFileSync(resolve(dir, "README.md"), "utf8"), md, "docs/api/README.md is out of date");

  const doc = JSON.parse(json);
  assert.equal(doc.openapi, "3.1.0");
  // The send API: public (module key), body schema from its own validation.
  const send = doc.paths["/v1/send"].post;
  assert.deepEqual(send.security, []);
  const body = send.requestBody.content["application/json"].schema;
  assert.ok(body.properties.to && body.properties.idempotency_key, "send body comes from its zod schema");
  // A session endpoint with a path parameter.
  const dom = doc.paths["/v1/orgs/{orgId}/domains"].post;
  assert.deepEqual(dom.security, [{ session: [] }]);
  assert.deepEqual(dom.parameters.map((p: { name: string }) => p.name), ["orgId"]);
  // Unprefixed paths stay unprefixed.
  assert.ok(doc.paths["/health"]?.get && doc.paths["/.well-known/mta-sts.txt"]?.get);
  assert.ok(!Object.keys(doc.paths).some((p) => p.includes(":")), "path parameters use {name}");
  const ids = Object.values(doc.paths).flatMap((ops) => Object.values(ops as Record<string, { operationId: string }>).map((o) => o.operationId));
  assert.equal(new Set(ids).size, ids.length, "operation ids are unique");
});
