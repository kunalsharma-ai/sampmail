import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveImportHost, targetFor } from "../../src/webmail/import.js";

const says = (re: RegExp) => (e: any) => re.test(JSON.stringify(e.getResponse()));

test("imports refuse private and internal servers unless allowed", async () => {
  for (const h of ["127.0.0.1", "10.0.0.5", "192.168.1.10", "169.254.169.254", "[::1]"]) await assert.rejects(resolveImportHost(h, false), says(/private or internal/), h);
  await assert.rejects(resolveImportHost("not a host", false));
  await assert.rejects(resolveImportHost("localhost", false));
  assert.equal(await resolveImportHost("127.0.0.1", true), "127.0.0.1");
  assert.equal(await resolveImportHost("8.8.8.8", false), "8.8.8.8");
});

test("folders map to this mailbox's folders", () => {
  assert.equal(targetFor({ path: "INBOX", delimiter: ".", specialUse: "\\Inbox" }, "/"), "INBOX");
  assert.deepEqual(targetFor({ path: "[Gmail]/Sent Mail", delimiter: "/", specialUse: "\\Sent" }, "/"), { special: ["\\Sent", "Sent"] });
  assert.equal(targetFor({ path: "INBOX.Projects.2025", delimiter: ".", specialUse: undefined }, "/"), "Projects/2025");
  assert.equal(targetFor({ path: "Clients/A/B", delimiter: "/", specialUse: undefined }, "."), "Clients.A.B");
  assert.equal(targetFor({ path: "Q1.2025", delimiter: "/", specialUse: undefined }, "."), "Q1-2025");
});
