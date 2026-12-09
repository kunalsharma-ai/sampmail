"use client";

import { StoreProvider, useStore } from "@/lib/store";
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
import { Developer } from "@/views/Developer";

function View() {
  const { route } = useStore();
  switch (route) {
    case "home": return <Home />;
    case "inbox": return <Inbox />;
    case "create": return <CreateMenu />;
    case "create-email": return <EmailWizard />;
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
    default: return <Planned route={route} />;
  }
}

function Root() {
  const { route } = useStore();
  // The public website and sign-up are outside the signed-in app shell.
  if (route === "site") return <PublicSite />;
  if (route === "signup") return <Signup />;
  return <Shell><View /></Shell>;
}

export default function Page() {
  return (
    <StoreProvider>
      <Root />
    </StoreProvider>
  );
}
