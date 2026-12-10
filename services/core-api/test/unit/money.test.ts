import { test } from "node:test";
import assert from "node:assert/strict";
import { financialYear, gst, prorate, validGstin } from "../../src/billing/money.js";

test("GST: CGST + SGST within the seller's state, IGST across states", () => {
  assert.deepEqual(gst(124500, "07", "07"), { cgst: 11205, sgst: 11205, igst: 0, total: 146910 });
  assert.deepEqual(gst(124500, "07", "27"), { cgst: 0, sgst: 0, igst: 22410, total: 146910 });
  assert.deepEqual(gst(1, "07", "07"), { cgst: 0, sgst: 0, igst: 0, total: 1 }, "rounds each half to the paisa");
  assert.deepEqual(gst(3, "07", "27"), { cgst: 0, sgst: 0, igst: 1, total: 4 });
});

test("Indian financial year, in India time", () => {
  assert.equal(financialYear(new Date("2026-12-09T10:00:00Z")), "26-27");
  assert.equal(financialYear(new Date("2027-03-31T18:00:00Z")), "26-27", "23:30 IST on 31 March");
  assert.equal(financialYear(new Date("2027-03-31T18:31:00Z")), "27-28", "00:01 IST on 1 April");
});

test("proration for the rest of a period", () => {
  const s = new Date("2026-12-01T00:00:00Z"), e = new Date("2027-01-01T00:00:00Z");
  assert.equal(prorate(31000, s, e, new Date("2026-12-17T00:00:00Z")), 15000);
  assert.equal(prorate(31000, s, e, new Date("2027-02-01T00:00:00Z")), 0);
  assert.equal(prorate(31000, s, e, new Date("2026-11-01T00:00:00Z")), 31000);
});

test("GSTIN check character", () => {
  assert.equal(validGstin("27AAPFU0939F1ZV"), true);
  assert.equal(validGstin("27AAPFU0939F1ZX"), false);
  assert.equal(validGstin("27aapfu0939f1zv"), false);
  assert.equal(validGstin("27AAPFU0939F1Z"), false);
});

test("exports: no IGST under a Letter of Undertaking, IGST without one; amounts in their currency", async () => {
  const { gst, money } = await import("../../src/billing/money.js");
  assert.deepEqual(gst(1497, "07", "96", { lut: "AD070325001234X" }), { cgst: 0, sgst: 0, igst: 0, total: 1497 });
  assert.deepEqual(gst(1497, "07", "96"), { cgst: 0, sgst: 0, igst: 269, total: 1766 });
  assert.equal(money(499, "USD"), "US$4.99"); assert.equal(money(14900, "INR"), "₹149.00");
});

test("ECB reference rates are read per euro", async () => {
  const { parseEcb } = await import("../../src/billing/geo.js");
  const r = parseEcb(`<gesmes:Envelope><Cube><Cube time='2026-12-09'><Cube currency='USD' rate='1.0500'/><Cube currency='INR' rate='92.40'/><Cube currency="GBP" rate="0.8400"/></Cube></Cube></gesmes:Envelope>`);
  assert.equal(r.get("USD"), 1.05); assert.equal(r.get("INR"), 92.4); assert.equal(r.get("GBP"), 0.84); assert.equal(r.size, 3);
});
