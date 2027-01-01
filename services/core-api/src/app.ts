import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import { json, raw, urlencoded, type NextFunction, type Request, type Response } from "express";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { AppModule } from "./app.module.js";
import { DavServer } from "./dav/server.js";
import { AUTOCONFIG_PATHS } from "./mailboxes/autoconfig.js";
import { Metrics } from "./common/metrics.js";
import type { Config } from "./config.js";
import type { DnsResolver } from "./domains/dns-checker.js";

export async function createApp(config: Config, resolver?: DnsResolver, opts: { trustProxy?: string | boolean } = {}) {
  const app = await NestFactory.create<NestExpressApplication>(AppModule.register(config, resolver), { logger: ["error", "warn"] });
  app.disable("x-powered-by");
  app.use(app.get(Metrics).middleware());
  if (opts.trustProxy) app.set("trust proxy", opts.trustProxy);
  // Writing mail in webmail carries attachments (base64), so those two routes take larger bodies.
  // Webmail can be switched on, off or changed while the server runs, so its settings are read on each request.
  app.use(["/v1/webmail/send", "/v1/webmail/drafts", "/v1/webmail/schedule"], (req: Request, res: Response, next: NextFunction) => {
    if (!config.webmail) return next();
    json({ limit: Math.ceil(((config.webmail.maxAttachmentBytes ?? 7 * 1048576) * 4) / 3) + 2_000_000 })(req, res, next);
  });
  // Contact imports and campaign content are bigger than ordinary requests.
  app.use(/^\/v1\/orgs\/[^/]+\/(lists\/[^/]+\/import|campaigns(\/[^/]+)?|automations(\/[^/]+)?|designs(\/[^/]+)?)$/, json({ limit: "6mb" }));
  // Documents and pictures for AI analysis and AI Studio apps (10 MB files, base64-encoded).
  app.use(/^\/v1\/(orgs\/[^/]+\/ai\/(documents|apps\/[^/]+\/(test|run))|ai\/apps\/[^/]+\/run)$/, json({ limit: "15mb" }));
  // Writing and translation can carry long emails; AI Studio apps carry their instructions; test suites carry many cases.
  app.use(/^\/v1\/(orgs\/[^/]+\/(ai\/(write|translate|apps(\/[^/]+)?|employees(\/[^/]+)?|suggestions\/[^/]+\/approve))|platform\/ai\/suites(\/[^/]+)?)$/, json({ limit: "1mb" }));
  // Moving an organisation in from a SampMail export file.
  app.use(/^\/v1\/orgs\/[^/]+\/import$/, json({ limit: "60mb" }));
  // Restoring a mailbox folder from an mbox backup file.
  const mbox = raw({ type: () => true, limit: "60mb" });
  app.use("/v1/webmail/import-mbox", (req: Request, res: Response, next: NextFunction) => (config.webmail ? mbox(req, res, next) : next()));
  // Mail for shared inboxes arrives whole, attachments included (25 MB of attachments, base64-encoded).
  app.use(["/v1/relay/shared", "/v1/relay/scan"], raw({ type: ["message/rfc822", "text/plain"], limit: "40mb" }));
  // Replies written in a shared inbox can be long threads.
  app.use(/^\/v1\/orgs\/[^/]+\/(conversations\/[^/]+\/(reply|notes)|inboxes\/[^/]+\/conversations)$/, json({ limit: "1mb" }));
  // SAML providers post their signed answer as a form; single sign-on settings can carry a provider's metadata XML.
  app.use(/^\/v1\/auth\/saml\/[^/]+\/acs$/, urlencoded({ extended: false, limit: "1mb" }));
  app.use(/^\/v1\/orgs\/[^/]+\/sso$/, json({ limit: "1200kb" }));
  // SCIM clients (Microsoft Entra ID, Okta…) send application/scim+json.
  app.use("/v1/scim/v2", json({ type: ["application/scim+json", "application/json"], limit: "1mb" }));
  // One-click unsubscribe (RFC 8058) posts a form body.
  app.use("/v1/unsubscribe", urlencoded({ extended: false, limit: "10kb" }));
  // TLS reports (RFC 8460) arrive as application/tlsrpt+json or +gzip.
  app.use("/v1/tls-reports", raw({ type: () => true, limit: "5mb" }));
  // Gateway webhooks are signed over the exact bytes sent, so they're kept raw.
  app.use("/v1/payments/razorpay/webhook", raw({ type: () => true, limit: "1mb" }));
  // WhatsApp delivery updates are signed by Meta over the exact bytes; SMS gateways post JSON or forms.
  app.use(/^\/v1\/channels\/[^/]+\/whatsapp$/, raw({ type: () => true, limit: "1mb" }));
  app.use(/^\/v1\/channels\/[^/]+\/status$/, urlencoded({ extended: false, limit: "100kb" }));
  // CardDAV and CalDAV for phones and mail apps (contacts, calendars, tasks). Outside /v1: clients expect plain WebDAV paths.
  app.use(["/dav", "/.well-known/carddav", "/.well-known/caldav"], raw({ type: () => true, limit: "3mb" }), (req: Request, res: Response, next: NextFunction) => {
    app.get(DavServer).handle(req, res).catch(next);
  });
  app.useBodyParser("json", { limit: "100kb" });
  // Bounce and complaint reports from the relay arrive as raw email.
  app.useBodyParser("raw", { type: ["message/rfc822", "text/plain"], limit: "2mb" });
  if (config.corsOrigins.length) {
    app.enableCors({ origin: config.corsOrigins, methods: ["GET", "POST", "PUT", "PATCH", "DELETE"], allowedHeaders: ["authorization", "content-type", "x-webmail-session", "x-portal-session"], maxAge: 600 });
  }
  app.setGlobalPrefix("v1", { exclude: ["health", "metrics", ".well-known/mta-sts.txt", ...AUTOCONFIG_PATHS] });
  app.enableShutdownHooks();
  return app;
}
