import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { AppModule } from "./app.module.js";
import type { Config } from "./config.js";
import type { DnsResolver } from "./domains/dns-checker.js";

export async function createApp(config: Config, resolver?: DnsResolver, opts: { trustProxy?: string | boolean } = {}) {
  const app = await NestFactory.create<NestExpressApplication>(AppModule.register(config, resolver), { logger: ["error", "warn"] });
  app.disable("x-powered-by");
  if (opts.trustProxy) app.set("trust proxy", opts.trustProxy);
  app.useBodyParser("json", { limit: "100kb" });
  // Bounce and complaint reports from the relay arrive as raw email.
  app.useBodyParser("raw", { type: ["message/rfc822", "text/plain"], limit: "2mb" });
  if (config.corsOrigins.length) {
    app.enableCors({ origin: config.corsOrigins, methods: ["GET", "POST", "PUT", "PATCH", "DELETE"], allowedHeaders: ["authorization", "content-type", "x-webmail-session"], maxAge: 600 });
  }
  app.setGlobalPrefix("v1", { exclude: ["health"] });
  app.enableShutdownHooks();
  return app;
}
