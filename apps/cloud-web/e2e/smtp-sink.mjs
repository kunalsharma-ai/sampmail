/**
 * Tiny SMTP server for browser tests: accepts every message and writes it to MAIL_DIR/<recipient>.<n>.eml.
 *   MAIL_DIR=/tmp/mail PORT=2525 node e2e/smtp-sink.mjs   (needs the smtp-server package from services/core-api)
 */
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
const { SMTPServer } = createRequire(new URL("../../../services/core-api/package.json", import.meta.url))("smtp-server");
const dir = process.env.MAIL_DIR ?? "/tmp/mail";
mkdirSync(dir, { recursive: true });
let n = 0;
new SMTPServer({
  authOptional: true, disabledCommands: ["STARTTLS"], logger: false,
  onData(stream, session, cb) {
    const chunks = [];
    stream.on("data", (c) => chunks.push(c));
    stream.on("end", () => { for (const r of session.envelope.rcptTo) writeFileSync(`${dir}/${r.address}.${Date.now()}-${++n}.eml`, Buffer.concat(chunks)); cb(null, "2.0.0 Ok: queued as SINK"); });
  },
}).listen(Number(process.env.PORT ?? 2525), "127.0.0.1", () => console.log(`SMTP sink on ${process.env.PORT ?? 2525}, writing to ${dir}`));
