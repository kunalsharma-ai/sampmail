import { test } from "node:test";
import assert from "node:assert/strict";
import { messageIdFrom, parseReport, shouldSuppress } from "../../src/mailer/reports.js";
import { isPrivateAddress, sign, WebhookService } from "../../src/mailer/webhooks.js";
import { createHmac } from "node:crypto";

const ID = "c57df296-253a-40c4-bf86-e7f46aaba91b";

export const postfixBounce = (id: string, status = "5.1.1", diag = "550 5.1.1 <nobody@example.net>: Recipient address rejected: User unknown in virtual mailbox table") => [
  "From: MAILER-DAEMON@relay.mail.example.com (Mail Delivery System)",
  `To: bounces+${id}@bounce.mail.example.com`,
  "Subject: Undelivered Mail Returned to Sender",
  "MIME-Version: 1.0",
  'Content-Type: multipart/report; report-type=delivery-status;',
  '\tboundary="B1"',
  "", "--B1", "Content-Type: text/plain", "", "I'm sorry to have to inform you that your message could not be delivered.", "",
  "--B1", "Content-Type: message/delivery-status", "",
  "Reporting-MTA: dns; relay.mail.example.com", "",
  "Final-Recipient: rfc822; nobody@example.net", "Original-Recipient: rfc822;nobody@example.net",
  "Action: failed", `Status: ${status}`, "Remote-MTA: dns; mx.example.net",
  `Diagnostic-Code: smtp; ${diag}`, "",
  "--B1", "Content-Type: text/rfc822-headers", "", `X-SampMail-Message-Id: ${id}`, "Subject: Your code is 482913", "", "--B1--", "",
].join("\r\n");

export const arfComplaint = (id: string) => [
  "From: feedback@isp.example", "To: abuse@mail.example.com", "Subject: FW: Your code",
  'Content-Type: multipart/report; report-type=feedback-report; boundary="F1"', "",
  "--F1", "Content-Type: text/plain", "", "This is an email abuse report.", "",
  "--F1", "Content-Type: message/feedback-report", "", "Feedback-Type: abuse", "User-Agent: ISP-FBL/1.0", "Version: 1", "Original-Rcpt-To: <anita@example.net>", "",
  "--F1", "Content-Type: message/rfc822", "", "From: verify@myfrequentrewards.example", "X-SampMail-Message-ID:", ` ${id}`, "Subject: Your code", "", "Body", "--F1--", "",
].join("\r\n");

test("Postfix bounce: finds the message from the return address and reads the status", () => {
  const r = parseReport(postfixBounce(ID));
  assert.equal(r.kind, "bounce");
  if (r.kind !== "bounce") return;
  assert.equal(r.messageId, ID); assert.equal(r.status, "5.1.1"); assert.equal(r.recipient, "nobody@example.net");
  assert.match(r.diagnostic!, /User unknown/);
});

test("delays, complaints, and the message id from a folded header", () => {
  assert.equal(parseReport(postfixBounce(ID).replace("Action: failed", "Action: delayed").replace("Status: 5.1.1", "Status: 4.4.1")).kind, "delay");
  const c = parseReport(arfComplaint(ID));
  assert.equal(c.kind, "complaint"); assert.equal(c.messageId, ID);
  assert.equal(messageIdFrom("nothing here", `bounces+${ID.toUpperCase()}@b.example`), ID);
  assert.equal(parseReport("Subject: hello\r\n\r\nJust a normal email").kind, "unknown");
});

test("only address problems suppress; policy and content rejections don't", () => {
  assert.equal(shouldSuppress("5.1.1", null), true);
  assert.equal(shouldSuppress("5.2.1", null), true);
  assert.equal(shouldSuppress("5.7.1", "550 5.7.1 Message rejected as spam"), false);
  assert.equal(shouldSuppress("5.0.0", "550 User unknown"), true);
  assert.equal(shouldSuppress("5.0.0", "550 Policy rejection"), false);
});

test("private address detection covers IPv4, IPv6 and mapped forms", () => {
  for (const ip of ["127.0.0.1", "10.2.3.4", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1"]) assert.equal(isPrivateAddress(ip), true, ip);
  for (const ip of ["8.8.8.8", "203.0.113.9".replace("203.0.113", "104.16.1"), "2606:4700::1111"]) assert.equal(isPrivateAddress(ip), false, ip);
});

test("webhook URLs: https only, no internal addresses, no credentials", async () => {
  const svc = new WebhookService(null as any, { allowPrivateWebhooks: false } as any);
  for (const u of ["http://8.8.8.8/hook", "https://127.0.0.1/hook", "https://10.0.0.5/hook", "https://[::1]/hook", "https://169.254.169.254/latest", "https://user:pw@8.8.8.8/", "not a url"]) {
    await assert.rejects(svc.assertSafeUrl(u), u);
  }
  assert.equal((await svc.assertSafeUrl("https://8.8.8.8/hook")).hostname, "8.8.8.8");
});

test("webhook signature is an HMAC of timestamp and body", () => {
  const s = sign("whsec_test", '{"a":1}', 1765300000);
  assert.equal(s, `t=1765300000,v1=${createHmac("sha256", "whsec_test").update('1765300000.{"a":1}').digest("hex")}`);
});
