// Writes docs/api/openapi.json and docs/api/README.md from the API's own routes. Run: npm run docs:openapi -w @sampmail/core-api
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const { openApiDocs } = await import("../dist/src/common/openapi-docs.js");
const out = resolve(dirname(fileURLToPath(import.meta.url)), "../../../docs/api");
mkdirSync(out, { recursive: true });
const { json, md } = await openApiDocs();
writeFileSync(resolve(out, "openapi.json"), json);
writeFileSync(resolve(out, "README.md"), md);
console.log(`wrote ${out}/openapi.json and README.md`);
