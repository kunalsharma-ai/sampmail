import { loadConfig } from "./config.js";
import { createApp } from "./app.js";
import { migrate } from "./db/migrate.js";
import { DeliveryWorker } from "./mailer/delivery.worker.js";
import { WebhookService } from "./mailer/webhooks.js";
import { SmtpSubmission } from "./mailer/smtp-submission.js";
import { CampaignWorker } from "./campaigns/campaigns.js";
import { BillingWorker } from "./billing/billing.js";
import { ServersService } from "./servers/servers.js";
import { PoolsService } from "./servers/pools.js";
import { AutomationWorker } from "./automation/automation.js";
import { AiWorker } from "./ai/worker.js";
import { DeliveryGuard } from "./reports/intelligence.js";
import { LaterWorker } from "./webmail/later.js";
import { ImportWorker } from "./webmail/import.js";
import { RetentionWorker } from "./compliance/compliance.js";

const config = loadConfig();
if (process.env.MIGRATE_ON_START === "true") await migrate(config.databaseUrl);
const app = await createApp(config, undefined, { trustProxy: process.env.TRUST_PROXY || false });
await app.listen(config.port);
if (process.env.RUN_DELIVERY_WORKER !== "false") {
  app.get(DeliveryWorker).start();
  app.get(WebhookService).start();
  app.get(CampaignWorker).start();
  app.get(AutomationWorker).start();
  app.get(AiWorker).start();
  app.get(DeliveryGuard).start();
  app.get(BillingWorker).start();
  app.get(ServersService).startHealthChecks();
  app.get(PoolsService).startBlocklistChecks();
  app.get(LaterWorker).start();
  app.get(ImportWorker).start();
  app.get(RetentionWorker).start();
}
if (config.smtpSubmission) await app.get(SmtpSubmission).start();
console.log(`SampMail ${config.product} API listening on :${config.port}`);
