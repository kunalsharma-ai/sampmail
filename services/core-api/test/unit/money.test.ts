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
