/**
 * Send one email from the command line, then print its status. Also used by SampMail's own end-to-end tests.
 *
 *   SAMPMAIL_API_URL=https://core-api.example.com SAMPMAIL_API_KEY=smk_… \
 *   node --experimental-strip-types examples/send.ts anita@example.com verify-email '{"name":"Anita","code":"482913","minutes":"10"}'
 */
import { SampMail, SampMailError } from "../src/index.ts";

const [to, template, vars = "{}"] = process.argv.slice(2);
if (!to || !template) { console.error("Usage: send.ts <to> <template> [vars-json]"); process.exit(2); }
const mail = new SampMail({ apiUrl: process.env.SAMPMAIL_API_URL ?? "", apiKey: process.env.SAMPMAIL_API_KEY ?? "" });
try {
  const sent = await mail.send({ to, template, vars: JSON.parse(vars) });
  const info = await mail.status(sent.id);
  console.log(JSON.stringify({ id: sent.id, status: info.status, duplicate: sent.duplicate }));
} catch (e) {
  if (e instanceof SampMailError) { console.log(JSON.stringify({ error: e.code, status: e.status, message: e.message, canFallBack: e.canFallBack })); process.exit(1); }
  throw e;
}
