import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../../src/config.js";

test("the DMARC report mailbox is optional", () => {
  const env = { SAMPMAIL_SECRET_KEY: Buffer.alloc(32, 1).toString("base64"), DATABASE_URL: "postgres://x", MAIL_SPF_INCLUDE: "a:mail.example.com", MAIL_MX_HOSTS: "mail.example.com" };
  assert.equal(loadConfig(env).mail.dmarcReportTo, null);
  assert.equal(loadConfig({ ...env, MAIL_DMARC_REPORT_TO: "" }).mail.dmarcReportTo, null);
  assert.equal(loadConfig({ ...env, MAIL_DMARC_REPORT_TO: "dmarc@example.com" }).mail.dmarcReportTo, "dmarc@example.com");
});
