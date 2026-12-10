import { test } from "node:test";
import assert from "node:assert/strict";
import { decide, type Measure } from "../../src/infra/autoscale.js";
import { planHealing, resolved, type PastAction } from "../../src/infra/healing.js";
import { simulate, weakPoints, SHARED, type TwinModel } from "../../src/infra/twin.js";
import { userData } from "../../src/infra/providers.js";
import type { Check } from "../../src/servers/validate.js";

const policy = { min_servers: 1, max_servers: 4, scale_up_pct: 75, scale_down_pct: 25 };
const m = (o: Partial<Measure>): Measure => ({ servers: 2, pending: 0, draining: 0, capacityPerHour: 1000, handedLastHour: 0, backlog: 0, utilisation: 50, ...o });
const ok = { cooledDown: true, removable: true, open: false };

test("autoscale: below minimum adds a server even with nothing measured", () => {
  assert.equal(decide(policy, m({ servers: 0, utilisation: null }), ok).direction, "up");
});
test("autoscale: scales up above the threshold, not past the maximum, not while one is coming", () => {
  assert.equal(decide(policy, m({ utilisation: 80 }), ok).direction, "up");
  assert.equal(decide(policy, m({ servers: 4, utilisation: 120 }), ok).direction, null);
  assert.equal(decide(policy, m({ servers: 2, pending: 1, utilisation: 90 }), ok).direction, null);
  assert.equal(decide(policy, m({ utilisation: 90 }), { ...ok, cooledDown: false }).direction, null);
  assert.equal(decide(policy, m({ utilisation: 90 }), { ...ok, open: true }).direction, null);
});
test("autoscale: scales down only servers it added, never below the minimum", () => {
  assert.equal(decide(policy, m({ utilisation: 10 }), ok).direction, "down");
  assert.equal(decide(policy, m({ utilisation: 10 }), { ...ok, removable: false }).direction, null);
  assert.equal(decide(policy, m({ servers: 1, utilisation: 10 }), ok).direction, null);
  assert.equal(decide(policy, m({ utilisation: 10, draining: 1 }), ok).direction, null);
  assert.equal(decide(policy, m({ utilisation: 50 }), ok).direction, null);
});

const now = new Date("2026-12-10T12:00:00Z");
const svc = (data: Record<string, unknown>, status: "pass" | "fail" = "fail"): Check => ({ id: "services", title: "Services", status, message: "", data });
const port = (id: string, status: "pass" | "fail"): Check => ({ id, title: id, status, message: "" });
const ports = (s: "pass" | "fail") => ["smtp25", "submission", "submissions", "imaps"].map((id) => port(id, s));
const opts = { isolated: false, tlsMode: "letsencrypt" as const };
const ago = (action: string, hours: number, outcome = "failed"): PastAction => ({ action, outcome, at: new Date(now.getTime() - hours * 3_600_000) });

test("healing: restarts a mail service that is down, only known services", () => {
  const steps = planHealing([...ports("pass"), svc({ reached: true, down: ["dovecot", "sshd"], queue: 3, diskFreePct: 50 })], [], now, opts);
  assert.deepEqual(steps.map((s) => s.action), ["restart dovecot"]);
  assert.equal(steps[0].kind === "command" && steps[0].command, "systemctl restart dovecot");
});
test("healing: after 3 restarts in 6 hours it escalates once instead", () => {
  const checks = [...ports("pass"), svc({ reached: true, down: ["rspamd"] })];
  const h = [ago("restart rspamd", 1), ago("restart rspamd", 2), ago("restart rspamd", 5)];
  assert.deepEqual(planHealing(checks, h, now, opts).map((s) => s.kind), ["escalate"]);
  assert.deepEqual(planHealing(checks, [...h, ago("escalate: restart rspamd", 1, "escalated")], now, opts), []);
  assert.deepEqual(planHealing(checks, [ago("restart rspamd", 7), ago("restart rspamd", 8), ago("restart rspamd", 9)], now, opts).map((s) => s.kind), ["command"]);
});
test("healing: queue, disk and certificate", () => {
  const soon = new Date(now.getTime() + 5 * 86_400_000).toISOString();
  const checks = [port("smtp25", "pass"), { ...port("imaps", "pass"), data: { certExpires: soon } }, svc({ reached: true, down: [], queue: 9000, diskFreePct: 4 }, "pass")];
  assert.deepEqual(planHealing(checks, [], now, opts).map((s) => s.action), ["flush queue", "free disk", "renew certificate"]);
  assert.deepEqual(planHealing(checks, [], now, { ...opts, tlsMode: "selfsigned" }).map((s) => s.action), ["flush queue", "free disk"]);
  assert.deepEqual(planHealing(checks, [ago("flush queue", 0.5, "done"), ago("free disk", 2), ago("renew certificate", 3)], now, opts).map((s) => s.action),
    ["escalate: free disk", "escalate: renew certificate"]);
});
test("healing: an unreachable server is isolated, then restored when it answers", () => {
  const down = [...ports("fail"), svc({ reached: false, down: [] })];
  assert.deepEqual(planHealing(down, [], now, opts).map((s) => s.kind), ["isolate"]);
  assert.deepEqual(planHealing(down, [], now, { ...opts, isolated: true }).map((s) => s.kind), ["escalate"]);
  const back = [...ports("pass"), svc({ reached: true, down: [] }, "pass")];
  assert.deepEqual(planHealing(back, [], now, { ...opts, isolated: true }).map((s) => s.kind), ["restore"]);
  // SSH refused but mail ports answer: not unreachable, nothing to isolate.
  assert.deepEqual(planHealing([...ports("pass"), svc({ reached: false })], [], now, opts), []);
});
test("healing: judging a fix by the next check", () => {
  const step = { kind: "command" as const, problem: "", action: "restart postfix", command: "" };
  assert.equal(resolved(step, [svc({ down: [] })]), true);
  assert.equal(resolved(step, [svc({ down: ["postfix"] })]), false);
});

const model: TwinModel = {
  lanes: [{ name: "transactional", peakPerHour: 300, lastHour: 100 }, { name: "marketing", peakPerHour: 900, lastHour: 0 }, { name: SHARED, peakPerHour: 100, lastHour: 10 }],
  servers: [
    { id: "a", hostname: "a.example.com", status: "deployed", capacityPerHour: 1000, draining: false, healthy: true, ips: [{ ip: "192.0.2.1", pool: "transactional", status: "active" }] },
    { id: "b", hostname: "b.example.com", status: "deployed", capacityPerHour: 1000, draining: false, healthy: true, ips: [{ ip: "192.0.2.2", pool: "marketing", status: "active" }] },
    { id: "c", hostname: "c.example.com", status: "deployed", capacityPerHour: 1000, draining: false, healthy: true, ips: [{ ip: "192.0.2.3", pool: "marketing", status: "active" }] },
  ],
};
const lane = (r: ReturnType<typeof simulate>, n: string) => r.lanes.find((l) => l.name === n)!;

test("twin: capacity is split over the lanes a server serves", () => {
  const r = simulate(model);
  assert.equal(lane(r, "transactional").capacityPerHour, 500);
  assert.equal(lane(r, "marketing").capacityPerHour, 1000);
  assert.equal(lane(r, SHARED).capacityPerHour, 1500);
  assert.equal(lane(r, "marketing").status, "tight");
  assert.equal(lane(r, "transactional").status, "ok");
});
test("twin: losing a pool's only server falls back to shared sending", () => {
  const r = simulate(model, { serversDown: ["a"] });
  assert.equal(lane(r, "transactional").status, "fallback");
  assert.equal(lane(r, SHARED).demandPerHour, 400);
  assert.ok(r.recommendations.some((x) => x.startsWith("transactional:")));
  assert.deepEqual(weakPoints(model).map((w) => w.server).sort(), ["a", "b", "c"]);
});
test("twin: traffic growth, a listed address, and an added server", () => {
  assert.equal(lane(simulate(model, { trafficFactor: 2 }), "marketing").status, "over");
  assert.equal(lane(simulate(model, { ipsListed: ["192.0.2.2"] }), "marketing").capacityPerHour, 500);
  const more = simulate(model, { trafficFactor: 2, addServers: [{ pool: "marketing", emailsPerDay: 24_000 }] });
  assert.equal(lane(more, "marketing").capacityPerHour, 1500);
});

test("cloud-init carries only the SSH key and a host name", () => {
  const u = userData("ssh-ed25519 AAAA sampmail", "send1.example.com");
  assert.match(u, /^#cloud-config/);
  assert.match(u, /ssh-ed25519 AAAA sampmail/);
  assert.match(u, /send1\.example\.com/);
});
