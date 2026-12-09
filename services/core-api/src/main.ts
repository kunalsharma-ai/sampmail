import { loadConfig } from "./config.js";
import { createApp } from "./app.js";
import { migrate } from "./db/migrate.js";

const config = loadConfig();
if (process.env.MIGRATE_ON_START === "true") await migrate(config.databaseUrl);
const app = await createApp(config, undefined, { trustProxy: process.env.TRUST_PROXY || false });
await app.listen(config.port);
console.log(`SampMail ${config.product} API listening on :${config.port}`);
