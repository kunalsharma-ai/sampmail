"use client";

import { Hammer } from "lucide-react";
import { useStore, type Route } from "@/lib/store";
import { placeholderInfo } from "@/lib/nav";

/** Honest empty state for areas that are designed but not built yet. Never fakes functionality. */
export function Planned({ route }: { route: Route }) {
  const { openGuide, go } = useStore();
  const p = placeholderInfo[route];
  if (!p) return null;
  return (
    <div className="max-w-[760px] mx-auto mt-[6vh]">
      <section className="glass lum-border p-8 text-center" style={{ borderRadius: 28 }}>
        <div className="dim-icon mx-auto" style={{ width: 64, height: 64, borderRadius: 20 }}><p.icon size={28} /></div>
        <h1 className="text-[30px] font-extrabold mt-4">{p.title}</h1>
        <p className="muted mt-2 max-w-[520px] mx-auto">{p.summary}</p>
        <div className="chip mt-4 mx-auto"><Hammer size={12} /> Planned for Phase {p.phase}. Not in this prototype yet.</div>
        <div className="flex gap-2 justify-center mt-6 flex-wrap">
          {p.guide && <button className="btn" onClick={() => openGuide(p.guide!)}>Learn what it does</button>}
          <button className="btn btn-primary" onClick={() => go("home")}>Back to Home</button>
        </div>
      </section>
    </div>
  );
}
