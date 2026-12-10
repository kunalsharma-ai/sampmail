// Checks every language has every interface text: finds t("…"), tx("…") and msg("…") (including both sides of
// t(cond ? "a" : "b")) in src/, then looks each up in src/locales/*.json. Also flags translations that drop a {placeholder}.
//   node scripts/i18n-check.mjs            fails listing what's missing
//   node scripts/i18n-check.mjs --missing  prints the missing English texts as a JSON array (for translators)
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const ts = require("typescript");

const root = path.resolve(import.meta.dirname, "..");
const files = [];
(function walk(d) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (/\.tsx?$/.test(e.name)) files.push(p); } })(path.join(root, "src"));

const keys = new Map(); // text -> first place seen
for (const f of files) {
  const sf = ts.createSourceFile(f, fs.readFileSync(f, "utf8"), ts.ScriptTarget.Latest, true, f.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const strings = (n) => ts.isStringLiteralLike(n) ? [n.text] : ts.isConditionalExpression(n) ? [...strings(n.whenTrue), ...strings(n.whenFalse)] : ts.isParenthesizedExpression(n) ? strings(n.expression)
    : ts.isBinaryExpression(n) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(n.operatorToken.kind) ? strings(n.right) : [];
  (function visit(n) {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && ["t", "tx", "msg"].includes(n.expression.text) && n.arguments[0]) {
      for (const s of strings(n.arguments[0])) if (!keys.has(s)) keys.set(s, `${path.relative(root, f)}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1}`);
    }
    ts.forEachChild(n, visit);
  })(sf);
}

const holes = (s) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(",");
const dir = path.join(root, "src/locales");
const missingAll = new Set();
let problems = 0;
for (const file of fs.readdirSync(dir).filter((x) => x.endsWith(".json")).sort()) {
  const cat = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
  const missing = [...keys.keys()].filter((k) => !(k in cat));
  missing.forEach((m) => missingAll.add(m));
  const badHoles = Object.entries(cat).filter(([k, v]) => keys.has(k) && holes(k) !== holes(v));
  const unused = Object.keys(cat).filter((k) => !keys.has(k));
  if (missing.length || badHoles.length) {
    problems++;
    console.error(`${file}: ${missing.length} missing${badHoles.length ? `, ${badHoles.length} with wrong {placeholders}` : ""}`);
    for (const m of missing.slice(0, 15)) console.error(`  missing: ${JSON.stringify(m)}  (${keys.get(m)})`);
    for (const [k] of badHoles) console.error(`  placeholders differ: ${JSON.stringify(k)}`);
  }
  if (unused.length) console.log(`${file}: ${unused.length} no longer used (fine to delete)`);
}
if (process.argv.includes("--missing")) { console.log(JSON.stringify([...missingAll], null, 1)); process.exit(0); }
if (problems) { console.error(`\nAdd the missing texts to src/locales/*.json.`); process.exit(1); }
console.log(`i18n: ${keys.size} interface texts, every language complete.`);
