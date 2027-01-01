import { readFileSync } from "node:fs";

/** What mail apps connect to. Incoming mail is always TLS from the start; outgoing is that or STARTTLS. */
export interface MailClient { imapHost: string; imapPort: number; smtpHost: string; smtpPort: number; smtpTls: "tls" | "starttls" }

/** Configuration from environment variables. Fails fast on anything missing or unsafe. */
export interface Config {
  databaseUrl: string;
  /** Connections each API process keeps to Postgres (DB_POOL_MAX). */
  dbPoolMax?: number;
  /** 32-byte key (base64) that encrypts TOTP secrets and DKIM private keys at rest. */
  secretKey: Buffer;
  port: number;
  /** Product this deployment serves. Core and Cloud run as separate deployments. */
  product: "core" | "cloud";
  /** DNS values customers must publish. Set by whoever operates the mail servers. */
  mail: { spfInclude: string; mxHosts: string[]; 
    /** MTA-STS: the host that serves https://mta-sts.<domain>/.well-known/mta-sts.txt; customers CNAME to it. */
    mtaStsHost?: string | null;
    /** TLS-RPT: where receivers send TLS reports (https://…/v1/tls-reports or mailto:…). */
    tlsRptRua?: string | null };
  sessionHours: number;
  /** Web app origins allowed to call the API from a browser (exact match). Empty means none. */
  corsOrigins: string[];
  /** Bearer token for GET /metrics (METRICS_TOKEN); metrics are off without it. */
  metricsToken?: string | null;
  /** Domain for per-message return addresses (bounces+<id>@domain). The relay must route it back to /v1/relay/inbound. */
  bounceDomain: string | null;
  /** Shared secret the relay uses to post bounce and complaint reports. */
  relayInboundToken: string | null;
  /** Allow webhooks to private/loopback addresses. Only for tests and closed networks. */
  allowPrivateWebhooks: boolean;
  /** Let organisations point customer-held keys at a key service (Vault/OpenBao) on a private address or plain http. Tests and closed networks only. */
  allowPrivateKeyService?: boolean;
  /** Mailbox backups: where encrypted backup data is kept (a directory on durable storage). Unset: backups are off. */
  backup?: { dir: string } | null;
  /** SMTP relay (the hosting team's Postfix) that takes outgoing mail. Unset: mail stays queued. */
  relay: { host: string; port: number; user?: string; pass?: string; tls: "require" | "opportunistic" | "none" } | null;
  /** Module that sends SampMail's own emails (password resets, invitations), as "<org-slug>/<module-slug>". Unset: no such emails. */
  systemMail?: { orgSlug: string; moduleSlug: string } | null;
  /** Public URL of the web app, used in links inside those emails. */
  webAppUrl?: string | null;
  /** Public URL of this API, for links that must reach it straight from an email (one-click unsubscribe). Unset: campaigns can't be sent. */
  publicApiUrl?: string | null;
  /** SMTP submission for applications that can't call the HTTP API. Username: anything; password: a module API key. */
  /** Where people's mail apps connect for mailboxes (run by the hosting team's Dovecot and Postfix). Shown in the web app. */
  mailClient?: MailClient | null;
  /** SampMail's own mail server runs beside the API (OWN_MAIL_DIR, see platform/own-mail.ts): webmail and mailClient point at it. */
  ownMail?: { dir: string } | null;
  /** IMAP and SMTP servers the webmail connects to with each person's own mailbox password. Unset: no webmail. */
  webmail?: { imap: { host: string; port: number; tls: "tls" | "starttls" | "none" }; smtp: { host: string; port: number; tls: "tls" | "starttls" | "none" }; rejectUnauthorized: boolean; maxAttachmentBytes?: number;
    /** ManageSieve (Dovecot Pigeonhole, usually port 4190) for mail rules and automatic replies. Unset: those are off. */
    sieve?: { host: string; port: number; tls: "tls" | "starttls" | "none" } | null;
    /**
     * A Dovecot master user, so SampMail can reach a mailbox when its owner isn't signed in: snoozed mail coming back,
     * a scheduled message's copy in Sent, mail imports. Signs in as "<address><separator><user>". Unset: those are off.
     */
    master?: { user: string; password: string; separator: string } | null;
    /** Lets mail imports reach servers on private or internal addresses (tests, or an old server on the same network). */
    importAllowPrivate?: boolean } | null;
  /** SampMail Cloud's own details for GST invoices. Unset: no invoices can be issued (plans can't be bought). */
  seller?: Seller | null;
  /**
   * Where a visitor's country comes from. `header`: a country header set by the CDN or proxy in front (e.g.
   * cf-ipcountry); only trust it when every request passes through that proxy. `dbPath`: a MaxMind-format country
   * database (GeoLite2-Country.mmdb) on this server. Neither: the country is unknown and prices show in US$ (or the
   * default billing country's list).
   */
  geo?: { header: string | null; dbPath: string | null; defaultCountry: string };
  /** Daily exchange rates for showing prices in local currencies (European Central Bank reference rates). Null: off. */
  fxRatesUrl?: string | null;
  /** WhatsApp Cloud API base, version included (WHATSAPP_GRAPH_URL). Changeable when Meta retires a version. */
  whatsappGraphUrl?: string;
  /** Online payment gateway for invoices. Unset: online payment isn't offered (UPI and bank transfer still are). */
  payments?: { gateway: "razorpay"; keyId: string; keySecret: string; webhookSecret: string | null; apiUrl: string } | null;
  /** Razorpay's API, for keys set in Super Admin. Only tests change it. */
  razorpayApiUrl?: string;
  /** People (by sign-in email) who run the platform: they can record payments and, later, use super admin. */
  platformAdmins?: string[];
  /** SampMail's own model server (vLLM's OpenAI-compatible API). Null: AI features are off and say so. */
  ai?: {
    baseUrl: string; model: string; apiKey: string | null; timeoutMs: number; monthlyRequests: number;
    /** Optional second and third models on SampMail's own servers: for knowledge search by meaning, and for pictures. */
    embedding?: { baseUrl: string; model: string; apiKey: string | null } | null;
    vision?: { baseUrl: string; model: string; apiKey: string | null } | null;
  } | null;
  /** Redis that every API server shares for sign-in throttling. Unset: each server counts on its own (one server). */
  redisUrl?: string | null;
  /** Allow identity providers on plain http (local testing only). */
  ssoAllowHttp?: boolean;
  /**
   * Building mail servers with the server wizard (Ansible over SSH). Null: the wizard can plan and check servers but
   * not deploy them. `db` is the read-only database user the mail servers use (docs/infrastructure/mail-servers.md §1).
   */
  provisioning?: {
    playbookDir: string; ansibleBin: string; db: { host: string; port: number; name: string; user: string; password: string };
    apiUrl: string; apiNetworks: string[]; tlsMode: "letsencrypt" | "selfsigned"; letsencryptEmail: string | null; monitoringNetworks: string[];
  } | null;
  /** Server checks: hosts tried for outgoing port 25, and DNS blocklists (DNSBL zones). */
  serverChecks?: { port25Hosts: string[]; dnsbl: string[]; healthMinutes: number; probePorts?: Record<number, number>; healthCommand?: string; blocklistMinutes?: number };
  /** TLS when the delivery worker hands mail to SampMail's own mail servers (their API relay port). Default require. */
  serverRelayTls?: "require" | "opportunistic" | "none";
  /** Email preflight: an Rspamd controller (the same spam filter the mail servers run) that scores drafts. Null: content checks only. */
  rspamd?: { url: string; password: string | null } | null;
  smtpSubmission?: { port: number; publicHost: string | null; tls: { key: Buffer; cert: Buffer } | null; allowInsecure: boolean } | null;
}

export interface Seller {
  legalName: string; gstin: string; address: string; stateCode: string; email: string; invoicePrefix: string; bankDetails?: string | null; upiId?: string | null;
  /** GST Letter of Undertaking (ARN): with it, invoices to customers outside India are exports without IGST. Without it, IGST is charged. */
  lut?: string | null;
}
export const GSTIN = /^[0-9]{2}[A-Z0-9]{13}$/;
export const INVOICE_PREFIX = /^[A-Z0-9]{1,5}$/;
export const UPI_ID = /^[a-zA-Z0-9.\-_]{2,256}@[a-zA-Z][a-zA-Z0-9.\-]{1,64}$/;
export const RAZORPAY_API = "https://api.razorpay.com";
export const RAZORPAY_KEY = /^rzp_(test|live)_\w+$/;

export const HOSTED_AI = /(^|\.)(openai\.com|anthropic\.com|googleapis\.com|openai\.azure\.com|cognitiveservices\.azure\.com|openrouter\.ai|together\.xyz|together\.ai|groq\.com|mistral\.ai|cohere\.ai|cohere\.com|fireworks\.ai|deepseek\.com|x\.ai|perplexity\.ai|replicate\.com|huggingface\.co|amazonaws\.com)$/i;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const need = (k: string) => {
    const v = env[k];
    if (!v) throw new Error(`Missing required environment variable ${k}. See services/core-api/.env.example.`);
    return v;
  };
  const secretKey = Buffer.from(need("SAMPMAIL_SECRET_KEY"), "base64");
  if (secretKey.length !== 32) throw new Error("SAMPMAIL_SECRET_KEY must be 32 bytes, base64-encoded (openssl rand -base64 32).");
  const product = (env.SAMPMAIL_PRODUCT ?? "core") as Config["product"];
  if (product !== "core" && product !== "cloud") throw new Error("SAMPMAIL_PRODUCT must be core or cloud.");
  const razorpayApiUrl = (env.RAZORPAY_API_URL || RAZORPAY_API).replace(/\/+$/, "");
  return {
    databaseUrl: need("DATABASE_URL"),
    dbPoolMax: Math.max(2, Number(env.DB_POOL_MAX ?? 20) || 20),
    secretKey,
    port: Number(env.PORT ?? 4000),
    product,
    mail: {
      spfInclude: need("MAIL_SPF_INCLUDE").trim(),
      mxHosts: need("MAIL_MX_HOSTS").split(",").map((s) => s.trim()).filter(Boolean),
      mtaStsHost: env.MTA_STS_HOST?.trim().toLowerCase() || null,
      tlsRptRua: env.TLSRPT_RUA?.trim() || (env.PUBLIC_API_URL ? `${env.PUBLIC_API_URL.replace(/\/+$/, "")}/v1/tls-reports` : null),
    },
    sessionHours: Number(env.SESSION_HOURS ?? 12),
    relay: env.SMTP_RELAY_HOST ? {
      host: env.SMTP_RELAY_HOST,
      port: Number(env.SMTP_RELAY_PORT ?? 587),
      user: env.SMTP_RELAY_USER || undefined,
      pass: env.SMTP_RELAY_PASS || undefined,
      tls: (env.SMTP_RELAY_TLS ?? "require") as "require" | "opportunistic" | "none",
    } : null,
    bounceDomain: env.BOUNCE_DOMAIN || null,
    relayInboundToken: env.RELAY_INBOUND_TOKEN ? (env.RELAY_INBOUND_TOKEN.length >= 24 ? env.RELAY_INBOUND_TOKEN : (() => { throw new Error("RELAY_INBOUND_TOKEN must be at least 24 characters."); })()) : null,
    allowPrivateWebhooks: env.WEBHOOK_ALLOW_PRIVATE === "true",
    allowPrivateKeyService: env.KEY_SERVICE_ALLOW_PRIVATE === "true",
    backup: env.BACKUP_DIR ? { dir: env.BACKUP_DIR } : null,
    serverRelayTls: ((v) => (v === "require" || v === "opportunistic" || v === "none" ? v : (() => { throw new Error("SERVER_RELAY_TLS must be require, opportunistic or none."); })()))(env.SERVER_RELAY_TLS ?? "require"),
    ssoAllowHttp: env.SSO_ALLOW_HTTP_ISSUERS === "true",
    rspamd: env.RSPAMD_URL ? { url: env.RSPAMD_URL.replace(/\/+$/, ""), password: env.RSPAMD_PASSWORD || null } : null,
    redisUrl: env.REDIS_URL || null,
    systemMail: env.SYSTEM_MAIL_MODULE ? (() => {
      const [orgSlug, moduleSlug, extra] = env.SYSTEM_MAIL_MODULE.split("/").map((x) => x.trim());
      if (!orgSlug || !moduleSlug || extra !== undefined) throw new Error("SYSTEM_MAIL_MODULE must look like frequent-research/sampmail-system.");
      return { orgSlug, moduleSlug };
    })() : null,
    webAppUrl: env.WEB_APP_URL ? (() => {
      const u = new URL(env.WEB_APP_URL);
      if (u.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(u.hostname)) throw new Error("WEB_APP_URL must use https.");
      return u.toString().replace(/\/+$/, "");
    })() : null,
    publicApiUrl: env.PUBLIC_API_URL ? (() => {
      const u = new URL(env.PUBLIC_API_URL);
      if (u.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(u.hostname)) throw new Error("PUBLIC_API_URL must use https.");
      return u.toString().replace(/\/+$/, "");
    })() : null,
    ownMail: env.OWN_MAIL_DIR ? { dir: env.OWN_MAIL_DIR } : null,
    mailClient: env.MAIL_IMAP_HOST && env.MAIL_SMTP_HOST ? (() => {
      const port = (k: string, d: number) => { const n = Number(env[k] || d); if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`${k} must be a port number.`); return n; };
      const smtpTls = env.MAIL_SMTP_TLS || "starttls";
      if (smtpTls !== "tls" && smtpTls !== "starttls") throw new Error("MAIL_SMTP_TLS must be tls or starttls.");
      return { imapHost: env.MAIL_IMAP_HOST, imapPort: port("MAIL_IMAP_PORT", 993), smtpHost: env.MAIL_SMTP_HOST, smtpPort: port("MAIL_SMTP_PORT", 587), smtpTls };
    })() : null,
    webmail: env.WEBMAIL_IMAP_HOST && env.WEBMAIL_SMTP_HOST ? (() => {
      const tls = (k: string, d: string) => { const v = env[k] ?? d; if (!["tls", "starttls", "none"].includes(v)) throw new Error(`${k} must be tls, starttls or none.`); return v as "tls" | "starttls" | "none"; };
      return {
        imap: { host: env.WEBMAIL_IMAP_HOST, port: Number(env.WEBMAIL_IMAP_PORT ?? 993), tls: tls("WEBMAIL_IMAP_TLS", "tls") },
        smtp: { host: env.WEBMAIL_SMTP_HOST, port: Number(env.WEBMAIL_SMTP_PORT ?? 587), tls: tls("WEBMAIL_SMTP_TLS", "starttls") },
        rejectUnauthorized: env.WEBMAIL_TLS_INSECURE !== "true",
        // Files attached to one message, before encoding. 7 MB stays under Postfix's default 10 MB message_size_limit once base64-encoded.
        maxAttachmentBytes: Math.round(Number(env.WEBMAIL_MAX_ATTACHMENT_MB ?? 7) * 1024 * 1024),
        master: env.MAIL_MASTER_USER && env.MAIL_MASTER_PASSWORD ? { user: env.MAIL_MASTER_USER, password: env.MAIL_MASTER_PASSWORD, separator: env.MAIL_MASTER_SEPARATOR || "*" } : null,
        importAllowPrivate: env.MAIL_IMPORT_ALLOW_PRIVATE === "true",
        sieve: env.WEBMAIL_SIEVE_HOST ? { host: env.WEBMAIL_SIEVE_HOST, port: Number(env.WEBMAIL_SIEVE_PORT ?? 4190), tls: tls("WEBMAIL_SIEVE_TLS", "starttls") } : null,
      };
    })() : null,
    smtpSubmission: env.SMTP_SUBMISSION_PORT ? (() => {
      const tls = env.SMTP_TLS_KEY_FILE && env.SMTP_TLS_CERT_FILE ? { key: readFileSync(env.SMTP_TLS_KEY_FILE), cert: readFileSync(env.SMTP_TLS_CERT_FILE) } : null;
      const allowInsecure = env.SMTP_SUBMISSION_INSECURE === "true";
      if (!tls && !allowInsecure) throw new Error("SMTP submission needs SMTP_TLS_KEY_FILE and SMTP_TLS_CERT_FILE, so API keys never cross the network in clear text.");
      return { port: Number(env.SMTP_SUBMISSION_PORT), publicHost: env.SMTP_SUBMISSION_PUBLIC_HOST || null, tls, allowInsecure };
    })() : null,
    seller: env.SELLER_LEGAL_NAME ? (() => {
      const gstin = (env.SELLER_GSTIN ?? "").toUpperCase();
      if (!GSTIN.test(gstin)) throw new Error("SELLER_GSTIN must be a 15-character GSTIN.");
      const prefix = env.INVOICE_PREFIX ?? "SM";
      if (!INVOICE_PREFIX.test(prefix)) throw new Error("INVOICE_PREFIX must be 1-5 capital letters or digits (GST invoice numbers are at most 16 characters).");
      return { legalName: env.SELLER_LEGAL_NAME, gstin, address: need("SELLER_ADDRESS"), stateCode: gstin.slice(0, 2), email: need("SELLER_EMAIL"), invoicePrefix: prefix, bankDetails: env.SELLER_BANK_DETAILS?.replace(/\\n/g, "\n") || null,
        lut: env.SELLER_LUT_ARN?.trim() || null,
        upiId: env.SELLER_UPI_ID ? (UPI_ID.test(env.SELLER_UPI_ID.trim()) ? env.SELLER_UPI_ID.trim() : (() => { throw new Error("SELLER_UPI_ID must be a UPI ID like frequentresearch@icici."); })()) : null };
    })() : null,
    payments: env.RAZORPAY_KEY_ID ? (() => {
      if (!RAZORPAY_KEY.test(env.RAZORPAY_KEY_ID)) throw new Error("RAZORPAY_KEY_ID must look like rzp_live_… (or rzp_test_… for testing).");
      return { gateway: "razorpay" as const, keyId: env.RAZORPAY_KEY_ID, keySecret: need("RAZORPAY_KEY_SECRET"), webhookSecret: env.RAZORPAY_WEBHOOK_SECRET || null, apiUrl: razorpayApiUrl };
    })() : null,
    razorpayApiUrl,
    ai: env.AI_BASE_URL ? (() => {
      const url = new URL(env.AI_BASE_URL);
      // The master spec forbids hosted AI services in production: only SampMail's own model servers.
      if (HOSTED_AI.test(url.hostname)) throw new Error("AI_BASE_URL must point at SampMail's own model server (vLLM), not a hosted AI service.");
      const extra = (prefix: "AI_EMBEDDING" | "AI_VISION") => {
        if (!env[`${prefix}_MODEL`]) return null;
        const base = (env[`${prefix}_BASE_URL`] || env.AI_BASE_URL!).replace(/\/+$/, "");
        if (HOSTED_AI.test(new URL(base).hostname)) throw new Error(`${prefix}_BASE_URL must point at SampMail's own model server, not a hosted AI service.`);
        return { baseUrl: base, model: env[`${prefix}_MODEL`]!, apiKey: env[`${prefix}_API_KEY`] || env.AI_API_KEY || null };
      };
      return { baseUrl: env.AI_BASE_URL.replace(/\/+$/, ""), model: need("AI_MODEL"), apiKey: env.AI_API_KEY || null, timeoutMs: Number(env.AI_TIMEOUT_MS ?? 60_000), monthlyRequests: Number(env.AI_MONTHLY_REQUESTS_PER_ORG ?? 2000),
        embedding: extra("AI_EMBEDDING"), vision: extra("AI_VISION") };
    })() : null,
    geo: {
      header: env.GEOIP_HEADER?.trim().toLowerCase() || null,
      dbPath: env.GEOIP_DB?.trim() || null,
      defaultCountry: (() => { const c = (env.DEFAULT_BILLING_COUNTRY ?? "IN").trim().toUpperCase(); if (!/^[A-Z]{2}$/.test(c)) throw new Error("DEFAULT_BILLING_COUNTRY must be a two-letter country code such as IN or US."); return c; })(),
    },
    whatsappGraphUrl: (env.WHATSAPP_GRAPH_URL || "https://graph.facebook.com/v23.0").replace(/\/$/, ""),
    fxRatesUrl: env.FX_RATES_URL === "off" ? null : (env.FX_RATES_URL || "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml"),
    provisioning: env.MAIL_DB_PASSWORD ? (() => {
      if (!env.RELAY_INBOUND_TOKEN) throw new Error("Deploying mail servers needs RELAY_INBOUND_TOKEN (the servers use it to reach the API).");
      const apiUrl = env.MAIL_SERVER_API_URL || env.PUBLIC_API_URL;
      if (!apiUrl) throw new Error("Deploying mail servers needs MAIL_SERVER_API_URL (or PUBLIC_API_URL): where mail servers reach the API.");
      const tlsMode = (env.PROVISION_TLS_MODE ?? "letsencrypt") as "letsencrypt" | "selfsigned";
      if (!["letsencrypt", "selfsigned"].includes(tlsMode)) throw new Error("PROVISION_TLS_MODE must be letsencrypt or selfsigned.");
      if (tlsMode === "letsencrypt" && !env.LETSENCRYPT_EMAIL) throw new Error("Set LETSENCRYPT_EMAIL for the mail servers' certificates (or PROVISION_TLS_MODE=selfsigned for tests).");
      const list = (v?: string) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
      return {
        playbookDir: env.PROVISION_PLAYBOOK_DIR || new URL("../../../../infrastructure/ansible", import.meta.url).pathname,
        ansibleBin: env.ANSIBLE_PLAYBOOK_BIN || "ansible-playbook",
        db: { host: need("MAIL_DB_HOST"), port: Number(env.MAIL_DB_PORT ?? 5432), name: env.MAIL_DB_NAME ?? "sampmail_core", user: env.MAIL_DB_USER ?? "sampmail_mail", password: env.MAIL_DB_PASSWORD },
        apiUrl: apiUrl.replace(/\/+$/, ""), apiNetworks: list(env.MAIL_SERVER_API_NETWORKS), tlsMode, letsencryptEmail: env.LETSENCRYPT_EMAIL || null, monitoringNetworks: list(env.MONITORING_NETWORKS),
      };
    })() : null,
    serverChecks: {
      port25Hosts: (env.PORT25_PROBE_HOSTS ?? "gmail-smtp-in.l.google.com,mx1.mail.icloud.com,mta5.am0.yahoodns.net").split(",").map((s) => s.trim()).filter(Boolean),
      dnsbl: (env.DNSBL_ZONES ?? "zen.spamhaus.org,b.barracudacentral.org,bl.spamcop.net").split(",").map((s) => s.trim()).filter(Boolean),
      healthMinutes: Number(env.SERVER_HEALTH_MINUTES ?? 10),
      blocklistMinutes: Number(env.POOL_BLOCKLIST_MINUTES ?? 60),
    },
    platformAdmins: (env.PLATFORM_ADMIN_EMAILS ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
    metricsToken: env.METRICS_TOKEN ? (env.METRICS_TOKEN.length >= 24 ? env.METRICS_TOKEN : (() => { throw new Error("METRICS_TOKEN must be at least 24 characters."); })()) : null,
    corsOrigins: (env.CORS_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  };
}

export const CONFIG = Symbol("CONFIG");
