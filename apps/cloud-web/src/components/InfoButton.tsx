"use client";

import { guideById } from "@sampmail/sampguide";
import { useStore } from "@/lib/store";

/** The SampGuide "i" button placed beside important features. */
export function InfoButton({ id, className = "" }: { id: string; className?: string }) {
  const { openGuide } = useStore();
  const g = guideById(id);
  return (
    <button
      type="button"
      className={`info-btn ${className}`}
      aria-label={`What is ${g?.title ?? "this"}? Open SampGuide`}
      title={g ? `About ${g.title}` : "About this"}
      onClick={(e) => { e.stopPropagation(); openGuide(id); }}
    >
      i
    </button>
  );
}

export function SimBadge() {
  return (
    <span className="chip tone-warn" title="This prototype uses made-up data. Nothing is sent or created.">
      <span className="dot" /> Simulated data
    </span>
  );
}
