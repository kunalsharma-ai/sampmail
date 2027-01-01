import { AddonsController, AddonsService } from "./billing/addons.js";
import { Controller, Get, Inject, Module, type DynamicModule } from "@nestjs/common";
import { APP_GUARD, APP_INTERCEPTOR } from "@nestjs/core";
import { Resolver } from "node:dns/promises";
import { CONFIG, type Config } from "./config.js";
import { DbModule } from "./db/db.module.js";
import { Db } from "./db/db.service.js";
import { Public, SessionGuard } from "./common/auth.js";
import { MemoryThrottle, RedisThrottle, Throttle } from "./common/throttle.js";
import { AuditService } from "./audit/audit.service.js";
import { IdentityService } from "./identity/identity.service.js";
import { IdentityController } from "./identity/identity.controller.js";
import { AccessService } from "./orgs/access.service.js";
import { OrgsService } from "./orgs/orgs.service.js";
import { OrgsController } from "./orgs/orgs.controller.js";
import { DNS_RESOLVER, DomainsService } from "./domains/domains.service.js";
import { OrgPoolsController, PlatformPoolsController, PoolsService } from "./servers/pools.js";
import { MtaStsController, MtaStsPolicyController, MtaStsService } from "./domains/mta-sts.js";
import { DomainsController } from "./domains/domains.controller.js";
import type { DnsResolver } from "./domains/dns-checker.js";
import { ModulesService } from "./mailer/modules.service.js";
import { SendService } from "./mailer/send.service.js";
import { DeliveryWorker } from "./mailer/delivery.worker.js";
import { ModulesController, SendController } from "./mailer/mailer.controller.js";
import { WebhookService } from "./mailer/webhooks.js";
import { InboundController, InboundService } from "./mailer/inbound.js";
import { SampledgeController, SampledgeService } from "./mailer/sampledge.js";
import { SystemMail } from "./system/system-mail.js";
import { SmtpSubmission } from "./mailer/smtp-submission.js";
import { MailboxesController, MailboxesService } from "./mailboxes/mailboxes.js";
import { MailboxRecoveryController, MailboxRecoveryService } from "./mailboxes/recovery.js";
import { ListsController, ListsService } from "./campaigns/lists.js";
import { DeliveryReportService, ReportsController } from "./reports/delivery.js";
import { DesignsController, DesignsService } from "./designs/designs.js";
import { BillingController, BillingService, BillingWorker } from "./billing/billing.js";
import { ResellerController, ResellerService } from "./billing/resellers.js";
import { PlatformController, PlatformService } from "./platform/platform.js";
import { ServiceSettings, ServiceSettingsController } from "./platform/services.js";
import { PlatformAccess, StaffController, StaffService } from "./platform/staff.js";
import { RolesController, RolesService } from "./orgs/roles.js";
import { defaultRemote, OrgServersController, PlatformServersController, REMOTE, ServerRelayController, ServersService } from "./servers/servers.js";
import { FeatureGate, FeatureSwitches } from "./platform/features.js";
import { AiController, AiService } from "./ai/ai.js";
import { AiModels, AiRegistryController, AiRegistryService } from "./ai/models.js";
import { DocumentsController, DocumentsService } from "./ai/documents.js";
import { EvalController, EvalService } from "./ai/evals.js";
import { EmployeesController, EmployeesService } from "./ai/employees.js";
import { StudioApiController, StudioController, StudioService } from "./ai/studio.js";
import { AiWorker } from "./ai/worker.js";
import { PasskeyController, PasskeyService } from "./identity/passkeys.js";
import { SsoController, SsoService } from "./identity/sso.js";
import { SamlService } from "./identity/saml.js";
import { ScimController, ScimService, ScimSettingsController } from "./identity/scim.js";
import { PlanService } from "./billing/plans.js";
import { FxRates, GeoService, PricingController } from "./billing/geo.js";
import { BillingSettings, BillingSettingsController } from "./billing/settings.js";
import { PaymentsController, PaymentsService } from "./billing/payments.js";
import { ConversationsController, InboxesController, InboxesService, SharedInboundService, SharedRelayController } from "./inboxes/inboxes.js";
import { AutomationController, AutomationEnroller, AutomationService, AutomationWorker, EventsController } from "./automation/automation.js";
import { CampaignsController, CampaignsService, CampaignWorker, UnsubscribeController } from "./campaigns/campaigns.js";
import { ContactsController, ContactsService, SegmentsController, SegmentsService } from "./campaigns/segments.js";
import { TrackingController } from "./campaigns/tracking.js";
import { DeliveryGuard, IntelligenceController, IntelligenceService } from "./reports/intelligence.js";
import { DEFAULT_ATTACHMENT_BYTES, WebmailController, WebmailService } from "./webmail/webmail.js";
import { MailSettingsController, MailSettingsService } from "./webmail/settings.js";
import { SmimeController } from "./webmail/smime-controller.js";
import { SmimeService } from "./webmail/smime.js";
import { PgpController } from "./webmail/pgp-controller.js";
import { PgpService } from "./webmail/pgp.js";
import { ComplianceController, ComplianceService, RetentionWorker } from "./compliance/compliance.js";
import { ImportController, ImportService, ImportWorker } from "./webmail/import.js";
import { NotesController, NotesService } from "./webmail/notes.js";
import { LaterController, LaterService, LaterWorker } from "./webmail/later.js";
import { DavStore } from "./dav/store.js";
import { DavServer } from "./dav/server.js";
import { Metrics, MetricsController } from "./common/metrics.js";
import { OpenApiController } from "./common/openapi.js";
import { HostingProvidersController, PlatformProvidersController, ProvidersService } from "./servers/providers.js";
import { MfaResetService, OrgMfaResetController, PlatformMfaResetController } from "./identity/mfa-reset.js";
import { AccountPrivacyController, OrgPrivacyController, PrivacyService, PrivacyWorker } from "./privacy/privacy.js";
import { WorkspaceController, WorkspaceService } from "./dav/workspace.js";
import { MailProductivityController, MailProductivityService } from "./webmail/productivity.js";
import { HomeController, HomeService } from "./workspace/home.js";
import { PortabilityController, PortabilityService } from "./workspace/portability.js";
import { SetupController, SetupService } from "./workspace/setup.js";
import { CostController, CostService } from "./billing/costs.js";
import { MarketplaceController, MarketplaceService } from "./marketplace/marketplace.js";
import { WalletController, WalletService } from "./messaging/wallet.js";
import { ChannelsController, ChannelsService, ChannelWorker } from "./messaging/channels.js";
import { PlaygroundGate } from "./workspace/playground-gate.js";
import { RecoveryController, RecoveryService } from "./identity/recovery.js";
import { InvitationsController, InvitationsService } from "./orgs/invitations.js";
import { InfraController } from "./infra/infra.controller.js";
import { CloudsService, CloudWorker } from "./infra/clouds.js";
import { AutoscaleService, AutoscaleWorker } from "./infra/autoscale.js";
import { HealingService, HealingWorker } from "./infra/healing.js";
import { TwinService } from "./infra/twin.js";
import { DevtoolsController } from "./devtools/devtools.controller.js";
import { PreflightService } from "./devtools/preflight.js";
import { SimulatorService, SimulatorWorker } from "./devtools/simulator.js";
import { TraceService } from "./devtools/trace.js";
import { SlaService, SlaWorker } from "./devtools/sla.js";
import { KeysController, OrgKeys } from "./security/keys.js";
import { CopilotController, CopilotService } from "./security/copilot.js";
import { ConfidentialService, ConfidentialWorker, PortalController, WebmailConfidentialController } from "./security/portal.js";
import { BackupService, BackupsController, BackupWorker, WebmailBackupsController } from "./security/backups.js";
import { RelayScanController, ThreatService, ThreatsController, ThreatWorker, WebmailQuarantineController } from "./security/threats.js";

@Controller("health")
class HealthController {
  constructor(private db: Db, private throttle: Throttle) {}
  @Public() @Get()
  async health() {
    await this.db.query("SELECT 1");
    // Redis trouble doesn't stop the API (throttling falls back to this server), so it's reported, not fatal.
    return { ok: true, service: "sampmail-core-api", throttle: this.throttle.kind, redis: this.throttle.kind === "redis" ? (await this.throttle.healthy() ? "ok" : "unreachable") : null };
  }
}

/** What a signed-out client may know about this server: which product it is and how to reach SMTP submission. */
@Controller("meta")
class MetaController {
  constructor(@Inject(CONFIG) private config: Config, private switches: FeatureSwitches, private aiModels: AiModels) {}
  @Public() @Get()
  async meta() {
    const s = this.config.smtpSubmission;
    return { product: this.config.product, smtpSubmission: s ? { host: s.publicHost, port: s.port, starttls: !!s.tls } : null, passwordResetByEmail: !!this.config.systemMail && !!this.config.webAppUrl, mailboxes: this.config.mailClient ?? null, webmail: !!this.config.webmail, webmailRules: !!this.config.webmail?.sieve, webmailImport: !!this.config.webmail?.master, webmailSchedule: !!this.config.webmail && !!this.config.relay, webmailSnooze: !!this.config.webmail?.master, webmailAttachmentLimit: this.config.webmail ? (this.config.webmail.maxAttachmentBytes ?? DEFAULT_ATTACHMENT_BYTES) : null, campaigns: !!this.config.publicApiUrl, billing: this.config.product === "cloud", ai: !!(await this.aiModels.resolve("chat")), sso: !!this.config.publicApiUrl, features: await this.switches.all() };
  }
}

export function realResolver(): DnsResolver {
  const r = new Resolver({ timeout: 3000, tries: 2 });
  return { resolveTxt: (n) => r.resolveTxt(n), resolveMx: (n) => r.resolveMx(n), resolve4: (n) => r.resolve4(n), resolve6: (n) => r.resolve6(n), reverse: (ip) => r.reverse(ip) };
}

/** One modular monolith: identity, organisations, domains and audit, with strict module boundaries inside. */
@Module({})
export class AppModule {
  static register(config: Config, resolver: DnsResolver = realResolver()): DynamicModule {
    return {
      module: AppModule,
      global: true,
      imports: [DbModule],
      controllers: [CopilotController, WebmailConfidentialController, PortalController, BackupsController, WebmailBackupsController, KeysController, ThreatsController, WebmailQuarantineController, RelayScanController, MarketplaceController, WalletController, ChannelsController, CostController, SetupController, HomeController, PortabilityController, InfraController, MailProductivityController, DevtoolsController, SmimeController, PgpController, ComplianceController, ImportController, NotesController, WorkspaceController, LaterController, HealthController, MetaController, IdentityController, OrgsController, DomainsController, ModulesController, SampledgeController, SendController, InboundController, RecoveryController, InvitationsController, MailboxesController, MailboxRecoveryController, WebmailController, MailSettingsController, ListsController, CampaignsController, UnsubscribeController, SegmentsController, ContactsController, TrackingController, IntelligenceController, AutomationController, EventsController, ReportsController, DesignsController, InboxesController, ConversationsController, SharedRelayController, BillingController, AddonsController, PricingController, ResellerController, PlatformController, AiController, AiRegistryController, DocumentsController, EvalController, EmployeesController, StudioController, StudioApiController, PasskeyController, SsoController, PaymentsController, BillingSettingsController, ServiceSettingsController, ScimController, ScimSettingsController, StaffController, RolesController, PlatformServersController, OrgServersController, ServerRelayController, MtaStsPolicyController, MtaStsController, PlatformPoolsController, OrgPoolsController, MetricsController, OpenApiController, OrgPrivacyController, AccountPrivacyController, OrgMfaResetController, PlatformMfaResetController, HostingProvidersController, PlatformProvidersController],
      providers: [
        { provide: CONFIG, useValue: config },
        { provide: DNS_RESOLVER, useValue: resolver },
        { provide: REMOTE, useFactory: defaultRemote },
        { provide: Throttle, useFactory: () => (config.redisUrl ? new RedisThrottle(config.redisUrl) : new MemoryThrottle()) },
        { provide: APP_GUARD, useClass: SessionGuard },
        { provide: APP_INTERCEPTOR, useClass: FeatureGate },
        CloudsService, CloudWorker, AutoscaleService, AutoscaleWorker, HealingService, HealingWorker, TwinService, { provide: APP_INTERCEPTOR, useClass: PlaygroundGate }, SetupService, CostService, MarketplaceService, WalletService, ChannelsService, ChannelWorker, HomeService, PortabilityService,
        PreflightService, SimulatorService, SimulatorWorker, TraceService, SlaService, SlaWorker, MailProductivityService,
        FeatureSwitches, GeoService, FxRates, Metrics, PrivacyService, PrivacyWorker, MfaResetService, ProvidersService, PoolsService, MtaStsService, ServersService, PlatformAccess, ServiceSettings, StaffService, RolesService,
        OrgKeys, ThreatService, ThreatWorker, BackupService, BackupWorker, ConfidentialService, ConfidentialWorker, CopilotService,
        LaterService, LaterWorker, DavStore, DavServer, WorkspaceService, NotesService, ImportService, ImportWorker, ComplianceService, RetentionWorker, SmimeService, PgpService, AuditService, IdentityService, AccessService, OrgsService, DomainsService, ModulesService, SampledgeService, SendService, DeliveryWorker, WebhookService, InboundService, SystemMail, RecoveryService, InvitationsService, SmtpSubmission, MailboxesService, MailboxRecoveryService, WebmailService, MailSettingsService, ListsService, CampaignsService, CampaignWorker, SegmentsService, ContactsService, IntelligenceService, DeliveryGuard, AutomationEnroller, AutomationService, AutomationWorker, DeliveryReportService, DesignsService, InboxesService, SharedInboundService, PlanService, BillingSettings, BillingService, BillingWorker, AddonsService, ResellerService, PlatformService, AiService, AiModels, AiRegistryService, DocumentsService, EvalService, EmployeesService, StudioService, AiWorker, PasskeyService, SsoService, SamlService, ScimService, PaymentsService,
      ],
      exports: [CONFIG],
    };
  }
}
