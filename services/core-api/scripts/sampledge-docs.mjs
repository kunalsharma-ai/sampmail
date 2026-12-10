#!/usr/bin/env node
// Writes the Sampledge integration guides to docs/sampledge/. Run after changing the catalogue: npm run docs:sampledge
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { sampledgeDocs } from "../dist/src/mailer/sampledge.docs.js";

const dir = resolve(import.meta.dirname, "../../../docs/sampledge");
mkdirSync(dir, { recursive: true });
for (const [name, body] of Object.entries(sampledgeDocs())) writeFileSync(resolve(dir, name), body);
console.log(`Wrote ${Object.keys(sampledgeDocs()).length} guides to docs/sampledge/.`);
