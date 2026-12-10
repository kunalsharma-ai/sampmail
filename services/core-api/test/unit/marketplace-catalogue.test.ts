import { test } from "node:test";
import assert from "node:assert/strict";
import { CATALOGUE } from "../../src/marketplace/catalogue.js";
import { DesignBody } from "../../src/designs/designs.js";
import { Steps } from "../../src/automation/automation.js";
import { AppBody } from "../../src/ai/studio.js";
import { BLUEPRINTS } from "../../src/workspace/blueprints.js";

test("every catalogue item passes the same checks as the editors", () => {
  const ids = new Set<string>();
  for (const c of CATALOGUE) {
    assert.ok(!ids.has(c.id), `duplicate ${c.id}`); ids.add(c.id);
    const p = c.payload as any;
    if (c.kind === "design") {
      const d = DesignBody.safeParse({ name: c.title, kind: p.kind, doc: p.doc, sample: p.sample });
      assert.ok(d.success, `${c.id}: ${JSON.stringify(d.error?.issues)}`);
      assert.ok(p.doc.subject.trim() && p.doc.preheader.trim(), `${c.id} subject and preview text`);
      if (p.kind === "marketing") assert.ok(p.doc.blocks.some((b: any) => b.type === "footer" && b.unsubscribe), `${c.id} marketing mail needs an unsubscribe link`);
    } else if (c.kind === "automation") {
      const s = Steps.safeParse(p.steps);
      assert.ok(s.success, `${c.id}: ${JSON.stringify(s.error?.issues)}`);
      assert.ok(p.trigger === "list_joined" || /^[a-z0-9][a-z0-9._-]{1,60}$/.test(p.event), c.id);
    } else if (c.kind === "ai_app") {
      const a = AppBody.safeParse({ ...p, name: c.title });
      assert.ok(a.success, `${c.id}: ${JSON.stringify(a.error?.issues)}`);
    } else assert.ok(BLUEPRINTS.some((b) => b.id === p.blueprint), c.id);
  }
  for (const k of ["design", "automation", "ai_app", "blueprint"]) assert.ok(CATALOGUE.some((c) => c.kind === k), k);
});
