/**
 * Accessibility and small-screen test of every screen. For each route, in every theme, axe-core checks WCAG 2.2 A/AA
 * rules, and at phone width (390 px) the page must not scroll sideways. Exits 1 on any violation.
 *   (in apps/cloud-web) npx next build && npx serve out   — or any static server — then
 *   WEB_URL=http://127.0.0.1:8777/ node e2e/a11y.mjs        [THEMES=aurora,pearl] [ROUTES=home,inbox] [SHOTS_DIR=…]
 * Without NEXT_PUBLIC_SAMPMAIL_API_URL the build shows every screen with sample data, which is what this covers;
 * the live screens share the same components and styles.
 */
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const AXE = require.resolve("axe-core/axe.min.js");

const base = (process.env.WEB_URL ?? "http://127.0.0.1:8777/").replace(/\/?$/, "/");
const ROUTES = (process.env.ROUTES ?? "site,signup,home,inbox,create,create-email,domains,help,settings,accounts,transactional,campaigns,automation,ai,servers,delivery,security,developer,templates,billing,admin").split(",");
const THEMES = (process.env.THEMES ?? "aurora,obsidian,pearl,sapphire,emerald,violet,champagne,contrast,performance,adaptive").split(",");
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
const OUT = process.env.SHOTS_DIR;
if (OUT) mkdirSync(OUT, { recursive: true });

const b = await chromium.launch();
const problems = [];
let checks = 0;
for (const theme of THEMES) {
  const ctx = await b.newContext({ viewport: { width: 1440, height: 1000 } });
  await ctx.addInitScript((t) => localStorage.setItem("sampmail.prefs.v1", JSON.stringify({ theme: t, mode: "expert", fontSize: "normal", motion: "reduce", favourites: ["inbox"], hiddenWidgets: [] })), theme);
  const p = await ctx.newPage();
  for (const r of ROUTES) {
    await p.goto(`${base}#${r}`); await p.waitForLoadState("networkidle"); await p.waitForTimeout(300);
    await p.addScriptTag({ path: AXE });
    const res = await p.evaluate(async (tags) => window.axe.run(document, { runOnly: { type: "tag", values: tags }, resultTypes: ["violations"] }), TAGS);
    checks++;
    for (const v of res.violations) {
      problems.push(`${theme} #${r}: ${v.impact} ${v.id} (${v.nodes.length}) ${v.help}\n    ${v.nodes.slice(0, 3).map((n) => `${n.target.join(" ")} — ${(n.failureSummary ?? "").split("\n").slice(1, 2).join("").trim()}`).join("\n    ")}`);
    }
  }
  await ctx.close();
}
// Phone width, default theme: nothing wider than the screen.
const phone = await b.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
const pp = await phone.newPage();
for (const r of ROUTES) {
  await pp.goto(`${base}#${r}`); await pp.waitForLoadState("networkidle"); await pp.waitForTimeout(300);
  const w = await pp.evaluate(() => document.documentElement.scrollWidth);
  checks++;
  if (w > 392) problems.push(`phone #${r}: page is ${w}px wide on a 390px screen`);
  if (OUT) await pp.screenshot({ path: `${OUT}/phone-${r}.png` });
}
await b.close();
console.log(`${checks} checks over ${ROUTES.length} screens and ${THEMES.length} themes`);
if (problems.length) { console.log(problems.join("\n")); console.log(`${problems.length} problem(s)`); process.exit(1); }
console.log("a11y: ok");
