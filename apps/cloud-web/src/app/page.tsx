"use client";

import { Messaging } from "@/views/LiveMessaging";
import { Marketplace } from "@/views/LiveMarketplace";
import { useEffect, useState } from "react";
import { StoreProvider, useStore } from "@/lib/store";
import { SessionProvider, useSession } from "@/lib/session";
import { SignIn, MfaStep, CreateOrg } from "@/views/Auth";
import { Shell } from "@/components/Shell";
import { Home } from "@/views/Home";
import { Inbox } from "@/views/Inbox";
import { CreateMenu } from "@/views/CreateMenu";
import { EmailWizard } from "@/views/EmailWizard";
import { Domains } from "@/views/Domains";
import { Help } from "@/views/Help";
import { Settings } from "@/views/Settings";
import { Planned } from "@/views/Planned";
import { Transactional } from "@/views/Transactional";
import { Servers } from "@/views/Servers";
import { Campaigns } from "@/views/Campaigns";
import { Automation } from "@/views/Automation";
import { AiCentre } from "@/views/AiCentre";
import { PublicSite, Signup } from "@/views/PublicSite";
import { Delivery } from "@/views/Delivery";
import { Templates } from "@/views/Templates";
import { Security } from "@/views/Security";
import { Billing } from "@/views/Billing";
import { Admin } from "@/views/Admin";
import { Accounts } from "@/views/Accounts";
import { LiveAccounts } from "@/views/LiveAccounts";
import { Developer } from "@/views/Developer";
import { ActivityTimeline, Portability } from "@/views/LiveHome";
import { MagicSetup, Playground } from "@/views/LiveSetup";
import { LIVE } from "@/lib/api";
import { ConfirmRecovery, ForgotMailbox, ResetMailbox } from "@/views/MailboxRecovery";
import { clearAccountLink, InvitePage, readAccountLink, ResetPassword, type AccountLink } from "@/views/AccountLinks";
import { LanguageGate, t } from "@/lib/i18n";
import { readSecureLink, SecurePortal } from "@/views/SecurePortal";

function View() {
  const { route } = useStore();
  switch (route) {
    case "home": return <Home />;
    case "inbox": return <Inbox />;
    case "create": return <CreateMenu />;
    case "create-email": return LIVE ? <LiveAccounts create /> : <EmailWizard />;
    case "domains": return <Domains />;
    case "help": return <Help />;
    case "settings": return <Settings />;
    case "transactional": return <Transactional />;
    case "servers": return <Servers />;
    case "campaigns": return <Campaigns />;
    case "automation": return <Automation />;
    case "ai": return <AiCentre />;
    case "delivery": return <Delivery />;
    case "templates": return <Templates />;
    case "security": return <Security />;
    case "billing": return <Billing />;
    case "admin": return <Admin />;
    case "accounts": return <Accounts />;
    case "developer": return <Developer />;
    case "activity": return LIVE ? <ActivityTimeline /> : <Planned route={route} />;
    case "portability": return LIVE ? <Portability /> : <Planned route={route} />;
    case "marketplace": return LIVE ? <Marketplace /> : <Planned route={route} />;
    case "messaging": return LIVE ? <Messaging /> : <Planned route={route} />;
    case "setup": return LIVE ? <MagicSetup /> : <Planned route={route} />;
    case "playground": return LIVE ? <Playground /> : <Planned route={route} />;
    default: return <Planned route={route} />;
  }
}

function Root() {
  const { route } = useStore();
  const session = useSession();
  const [link, setLink] = useState<AccountLink | null>(null);
  const [secure, setSecure] = useState<string | null>(null);
  useEffect(() => {
    const read = () => { setLink(readAccountLink()); setSecure(readSecureLink()); };
    read();
    window.addEventListener("hashchange", read);
    return () => window.removeEventListener("hashchange", read);
  }, []);
  const done = () => { clearAccountLink(); setLink(null); };
  // A confidential message's page: for people outside SampMail, so before any sign-in.
  if (session.live && secure) return <SecurePortal token={secure} />;
  if (session.live && link?.kind === "reset") return <ResetPassword token={link.token} onDone={() => { done(); if (session.stage !== "signed-out") void session.logout(); }} />;
  if (session.live && link?.kind === "invite") return <InvitePage token={link.token} onDone={done} />;
  const openMail = () => { done(); window.location.hash = "inbox"; };
  if (session.live && link?.kind === "mailbox-confirm") return <ConfirmRecovery token={link.token} onDone={openMail} />;
  if (session.live && link?.kind === "mailbox-reset") return <ResetMailbox token={link.token} onDone={openMail} onAgain={() => { window.location.hash = "mailbox-forgot"; }} />;
  if (session.live && link?.kind === "mailbox-forgot") return <ForgotMailbox onBack={openMail} />;
  // The public website and sign-up are outside the signed-in app shell.
  if (route === "site") return <PublicSite />;
  if (route === "signup" && !session.live) return <Signup />;
  if (session.live) {
    if (session.stage === "loading") return <div className="min-h-dvh grid place-items-center muted" role="status">{t("Loading…")}</div>;
    if (session.stage === "signed-out") return <SignIn />;
    if (session.stage === "mfa") return <MfaStep />;
    if (!session.org) return <CreateOrg />;
  }
  return <Shell><View /></Shell>;
}

/** Everything on screen, in the person's language; a change of language redraws it. */
function Localised() {
  const { prefs } = useStore();
  return <LanguageGate lang={prefs.lang}><Root /></LanguageGate>;
}

export default function Page() {
  return (
    <StoreProvider>
      <SessionProvider>
        <Localised />
      </SessionProvider>
    </StoreProvider>
  );
}
