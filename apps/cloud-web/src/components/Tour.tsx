"use client";

import { useCallback, useEffect, useState } from "react";
import { ChevronLeft, ChevronRight, Pause, Play, RotateCcw, X } from "lucide-react";
import { useStore, type Route } from "@/lib/store";
import { LIVE } from "@/lib/api";

interface Step { route: Route; target: string; title: string; body: string }
export interface TourDef { id: string; title: string; steps: Step[] }

// Interactive guided tours (section 8). Targets are `data-tour` attributes.
export const tours: TourDef[] = [
  {
    id: "first-email", title: "Create your first email address",
    steps: [
      { route: "home", target: "card-create-email", title: "Start here", body: "Every common task lives on Home. This card creates a new email address." },
      { route: "create", target: "create-mailboxes", title: "Choose what to create", body: "Real mailboxes are grouped here. Aliases and senders are listed separately, because they are not inboxes." },
      ...(LIVE ? [
        { route: "create-email" as const, target: "new-mailbox", title: "Fill in the details", body: "Enter the person's name, their address and a domain you've proved you own. SampMail can make a strong password for you." },
      ] : [
        { route: "create-email" as const, target: "wizard-steps", title: "Follow the steps", body: "The wizard asks one simple question at a time. You can go back at any point." },
        { route: "create-email" as const, target: "wizard-body", title: "Answer each question", body: "Each step explains why it matters. Press the i button whenever a word is unfamiliar." },
        { route: "create-email" as const, target: "wizard-next", title: "Continue", body: "When you reach Review, SampMail shows exactly what will be created before anything happens." },
      ]),
    ],
  },
  {
    id: "connect-domain", title: "Connect your domain",
    steps: [
      { route: "domains", target: "domain-add", title: "Add your domain", body: "Type a domain you own, such as yourcompany.com." },
      { route: "domains", target: "domain-health", title: "Health at a glance", body: "Green means a check passed. Amber needs attention. Red blocks delivery." },
      { route: "domains", target: "domain-checks", title: "Fix each record", body: "Copy a record, paste it into your DNS provider, then press Verify. Explain shows what each record does." },
    ],
  },
  {
    id: "transactional", title: "Create a transactional email",
    steps: [
      { route: "create", target: "create-senders", title: "Application senders", body: "OTP and notification senders live here. They are sender identities, not mailboxes." },
      { route: "transactional", target: "tx-create", title: "Create a mail agent", body: "A mail agent gives one application its own sender, credentials, limits and delivery reports. Press it to walk through the five steps." },
    ],
  },
  {
    id: "campaign", title: "Create an email campaign",
    steps: [
      { route: "campaigns", target: "cp-create", title: "Start a campaign", body: "Four steps: audience, content, schedule and a pre-send check. Nothing goes out until it is approved." },
    ],
  },
  {
    id: "deploy-server", title: "Deploy a mail server",
    steps: [
      { route: "servers", target: "sv-flow", title: "See how mail flows", body: "Each box is a part of your mail system. Select one to see its health in plain language." },
      { route: "servers", target: "sv-create", title: "Create a server", body: "Ten simple questions. SampMail recommends a size, checks access, IPs and port 25, and refuses to deploy if any check fails." },
    ],
  },
  {
    id: "ai-employee", title: "Create your first AI employee",
    steps: [
      { route: "home", target: "card-ai-employee", title: "AI employees", body: "AI employees run on SampMail's own servers and start in draft-and-approval mode." },
      { route: "ai", target: "ai-create", title: "Create one", body: "Pick a role, a mailbox, the documents it may use, what it may do, and how independent it is. Money and admin actions are always blocked." },
    ],
  },
];

export function Tour() {
  const { tourId, startTour, go, route } = useStore();
  const tour = tours.find((t) => t.id === tourId);
  const [i, setI] = useState(0);
  const [paused, setPaused] = useState(false);
  const [rect, setRect] = useState<DOMRect | null>(null);

  useEffect(() => { setI(0); setPaused(false); }, [tourId]);
  const step = tour?.steps[i];

  // navigate to the step's page, then locate its element
  useEffect(() => {
    if (!step || paused) return;
    if (route !== step.route) go(step.route);
    let tries = 0;
    const find = () => {
      const el = document.querySelector<HTMLElement>(`[data-tour="${step.target}"]`);
      if (el) { el.scrollIntoView({ block: "center", behavior: "smooth" }); setTimeout(() => setRect(el.getBoundingClientRect()), 260); }
      else if (tries++ < 20) setTimeout(find, 60);
      else setRect(null);
    };
    find();
  }, [step, paused, route, go]);

  useEffect(() => {
    if (!step) return;
    const update = () => { const el = document.querySelector(`[data-tour="${step.target}"]`); setRect(el ? el.getBoundingClientRect() : null); };
    window.addEventListener("resize", update);
    document.getElementById("sm-main")?.addEventListener("scroll", update);
    return () => { window.removeEventListener("resize", update); document.getElementById("sm-main")?.removeEventListener("scroll", update); };
  }, [step]);

  const end = useCallback(() => startTour(null), [startTour]);
  if (!tour || !step) return null;

  if (paused) {
    return (
      <div className="glass glass-panel fixed z-[80] bottom-4 right-4 p-3 flex items-center gap-3 fade-in">
        <span className="text-[14px]">Tour paused: <b>{tour.title}</b></span>
        <button className="btn btn-sm btn-primary" onClick={() => setPaused(false)}><Play size={14} /> Resume</button>
        <button className="icon-btn" aria-label="End tour" onClick={end}><X size={16} /></button>
      </div>
    );
  }

  const pad = 8;
  const cardTop = rect ? Math.min(rect.bottom + 14, window.innerHeight - 230) : window.innerHeight / 2 - 100;
  const cardLeft = rect ? Math.max(12, Math.min(rect.left, window.innerWidth - 372)) : window.innerWidth / 2 - 180;

  return (
    <div className="fixed inset-0 z-[80]" aria-live="polite">
      {rect ? (
        <div className="absolute rounded-[18px] pointer-events-none transition-all" style={{
          top: rect.top - pad, left: rect.left - pad, width: rect.width + pad * 2, height: rect.height + pad * 2,
          boxShadow: "0 0 0 9999px rgba(4,7,15,0.62), 0 0 0 2px var(--accent-2), 0 0 30px 4px color-mix(in srgb, var(--accent-2) 50%, transparent)",
        }} />
      ) : <div className="absolute inset-0" style={{ background: "rgba(4,7,15,0.62)" }} />}
      <div role="dialog" aria-label={`Guided tour: ${tour.title}`} className="glass glass-panel absolute w-[min(360px,calc(100vw-24px))] p-4 fade-in" style={{ top: cardTop, left: cardLeft }}>
        <div className="text-[12px] font-semibold muted">Show me · {tour.title} · step {i + 1} of {tour.steps.length}</div>
        <h3 className="text-[18px] font-bold mt-1">{step.title}</h3>
        <p className="mt-1 mb-3">{step.body}</p>
        <div className="flex items-center gap-1 flex-wrap">
          <button className="icon-btn" aria-label="Previous step" disabled={i === 0} onClick={() => setI(i - 1)}><ChevronLeft size={18} /></button>
          <button className="icon-btn" aria-label="Pause tour" onClick={() => setPaused(true)}><Pause size={16} /></button>
          <button className="icon-btn" aria-label="Restart tour" onClick={() => setI(0)}><RotateCcw size={16} /></button>
          <button className="btn btn-sm btn-ghost" onClick={end}>Skip</button>
          <span className="flex-1" />
          {i < tour.steps.length - 1
            ? <button className="btn btn-sm btn-primary" onClick={() => setI(i + 1)}>Next <ChevronRight size={14} /></button>
            : <button className="btn btn-sm btn-primary" onClick={end}>Finish</button>}
        </div>
      </div>
    </div>
  );
}
