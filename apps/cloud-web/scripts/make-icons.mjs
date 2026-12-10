// Renders public/icons/icon.svg to the PNG sizes the web app manifest and iOS need. Run after changing the icon.
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const dir = new URL("../public/icons/", import.meta.url).pathname;
const svg = readFileSync(dir + "icon.svg", "utf8");
const b = await chromium.launch();
for (const [size, name] of [[192, "icon-192.png"], [512, "icon-512.png"], [180, "apple-touch-icon.png"]]) {
  const p = await b.newPage({ viewport: { width: size, height: size }, deviceScaleFactor: 1 });
  await p.setContent(`<html><body style="margin:0">${svg.replace("<svg ", `<svg width="${size}" height="${size}" `)}</body></html>`);
  await p.screenshot({ path: dir + name, omitBackground: false });
  await p.close();
}
await b.close();
console.log("icons written to", dir);
