// Copies the static export to ./preview with relative asset paths, so the
// prototype can be opened from any sub-path (shareable preview pages, file servers).
import { cpSync, readFileSync, writeFileSync, rmSync, readdirSync } from "node:fs";
import { join } from "node:path";

const out = new URL("../out/", import.meta.url).pathname;
const dest = new URL("../preview/", import.meta.url).pathname;
rmSync(dest, { recursive: true, force: true });
cpSync(join(out, "_next"), join(dest, "_next"), { recursive: true });

const rel = (s) => s.replaceAll('"/_next/', '"./_next/').replaceAll("'/_next/", "'./_next/").replaceAll('\\"/_next/', '\\"./_next/');
writeFileSync(join(dest, "index.html"), rel(readFileSync(join(out, "index.html"), "utf8")));
const chunks = join(dest, "_next/static/chunks");
for (const f of readdirSync(chunks)) if (f.endsWith(".js")) writeFileSync(join(chunks, f), rel(readFileSync(join(chunks, f), "utf8")));
console.log("preview written to", dest);
