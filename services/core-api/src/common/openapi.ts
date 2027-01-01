import { AUTOCONFIG_PATHS } from "../mailboxes/autoconfig.js";
import { Controller, Get, RequestMethod } from "@nestjs/common";
import { METHOD_METADATA, PATH_METADATA, ROUTE_ARGS_METADATA } from "@nestjs/common/constants.js";
import { ModulesContainer } from "@nestjs/core";
import { z, type ZodType } from "zod";
import { Public } from "./auth.js";
import { Zod } from "./zod.js";

/** Paths served outside /v1 (see app.ts setGlobalPrefix). */
const UNPREFIXED = new Set(["health", "metrics", ".well-known/mta-sts.txt", ...AUTOCONFIG_PATHS]);
const PUBLIC_KEY = "sm:public";
const VERBS: Record<number, string> = {
  [RequestMethod.GET]: "get", [RequestMethod.POST]: "post", [RequestMethod.PUT]: "put", [RequestMethod.PATCH]: "patch", [RequestMethod.DELETE]: "delete",
};
const BODY = 3; // RouteParamtypes.BODY

const words = (name: string) => {
  const s = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/_/g, " ").toLowerCase().trim();
  return s.charAt(0).toUpperCase() + s.slice(1);
};
const join = (...parts: string[]) => "/" + parts.flatMap((p) => p.split("/")).filter(Boolean).join("/");

function tagOf(path: string) {
  const seg = path.replace(/^\/v1\//, "/").split("/").filter(Boolean);
  if (seg[0] === "orgs" && seg.length > 2) return seg[2];
  if (seg[0] === "platform" && seg.length > 1) return `platform ${seg[1]}`;
  return seg[0] ?? "root";
}

function bodySchema(controller: Function, method: string): unknown | null {
  const args = Reflect.getMetadata(ROUTE_ARGS_METADATA, controller, method) as Record<string, { pipes?: unknown[] }> | undefined;
  for (const [key, arg] of Object.entries(args ?? {})) {
    if (Number(key.split(":")[0]) !== BODY) continue;
    const pipe = arg.pipes?.find((p) => p instanceof Zod) as unknown as { schema: ZodType } | undefined;
    if (!pipe) return {};
    try {
      const { $schema: _drop, ...schema } = z.toJSONSchema(pipe.schema, { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
      return schema;
    } catch { return {}; }
  }
  return null;
}

/**
 * The API's OpenAPI 3.1 description, read from the running application's own routes: every controller method, its
 * path parameters, whether it needs a session, and the JSON Schema of its request body taken from the same zod
 * schema that validates it. It can't drift from the code. Served at GET /v1/openapi.json; docs/api/openapi.json is a
 * copy (npm run docs:openapi), checked in CI.
 */
export function buildOpenApi(modules: ModulesContainer, version = "1") {
  const paths: Record<string, Record<string, unknown>> = {};
  const seen = new Set<Function>();
  for (const mod of modules.values()) {
    for (const wrapper of mod.controllers.values()) {
      const ctrl = wrapper.metatype as Function | null;
      if (!ctrl || seen.has(ctrl)) continue;
      seen.add(ctrl);
      const base = (Reflect.getMetadata(PATH_METADATA, ctrl) as string | undefined) ?? "";
      const classPublic = Reflect.getMetadata(PUBLIC_KEY, ctrl) === true;
      for (const name of Object.getOwnPropertyNames(ctrl.prototype)) {
        if (name === "constructor") continue;
        const handler = (ctrl.prototype as Record<string, unknown>)[name];
        if (typeof handler !== "function") continue;
        const sub = Reflect.getMetadata(PATH_METADATA, handler) as string | string[] | undefined;
        const verb = VERBS[Reflect.getMetadata(METHOD_METADATA, handler) as number];
        if (sub === undefined || !verb) continue;
        for (const [i, s] of (Array.isArray(sub) ? sub : [sub]).entries()) {
          const raw = join(base, s);
          const full = UNPREFIXED.has(raw.slice(1)) ? raw : join("v1", raw);
          const oaPath = full.replace(/:([A-Za-z0-9_]+)/g, "{$1}");
          const params = [...full.matchAll(/:([A-Za-z0-9_]+)/g)].map((m) => ({ name: m[1], in: "path", required: true, schema: { type: "string" } }));
          const isPublic = classPublic || Reflect.getMetadata(PUBLIC_KEY, handler) === true;
          const body = bodySchema(ctrl, name);
          const op: Record<string, unknown> = {
            operationId: `${ctrl.name.replace(/Controller$/, "")}_${name}${i ? `_${i + 1}` : ""}`,
            summary: `${words(name)} · ${full.replace(/^\/v1\/(orgs\/:orgId\/)?/, "").split("/").filter((x) => x && !x.startsWith(":")).join(" › ") || "root"}`,
            tags: [tagOf(full)],
            ...(params.length ? { parameters: params } : {}),
            ...(body !== null ? { requestBody: { required: true, content: { "application/json": { schema: body } } } } : {}),
            security: isPublic ? [] : [{ session: [] }],
            responses: {
              "200": { description: "Success. Creating endpoints may answer 201 or 202." },
              ...(body !== null ? { "400": { $ref: "#/components/responses/Invalid" } } : {}),
              ...(isPublic ? {} : { "401": { $ref: "#/components/responses/Unauthenticated" }, "403": { $ref: "#/components/responses/Forbidden" } }),
            },
            ...(isPublic ? { description: "No session needed. Where the endpoint has its own credential (a module API key smk_…, a relay token, a SCIM token or a signature), it is checked by the endpoint." } : {}),
          };
          (paths[oaPath] ??= {})[verb] = op;
        }
      }
    }
  }
  const sorted = Object.fromEntries(Object.entries(paths).sort(([a], [b]) => a.localeCompare(b)));
  const error = { type: "object", required: ["error", "message"], properties: {
    error: { type: "string", description: "Stable machine-readable code, e.g. invalid_request, not_found, rate_limited." },
    message: { type: "string", description: "What went wrong, in plain language, safe to show to a person." },
    fields: { type: "array", items: { type: "object", properties: { field: { type: "string" }, problem: { type: "string" } } } },
  } };
  return {
    openapi: "3.1.0",
    info: { title: "SampMail API", version, description: "SampMail Cloud and Core API. Errors always carry { error, message } in plain language. Guides: docs/api/README.md." },
    servers: [{ url: "/" }],
    tags: [...new Set(Object.values(sorted).flatMap((ops) => Object.values(ops).map((o) => (o as { tags: string[] }).tags[0])))].sort().map((name) => ({ name })),
    paths: sorted,
    components: {
      securitySchemes: {
        session: { type: "http", scheme: "bearer", description: "A session token (sms_…) from POST /v1/auth/login, after MFA when the account has it." },
        moduleKey: { type: "http", scheme: "bearer", description: "A module API key (smk_…) for POST /v1/send, /v1/events and AI Studio apps." },
      },
      schemas: { Error: error },
      responses: {
        Invalid: { description: "Some fields need fixing.", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        Unauthenticated: { description: "Missing or expired session.", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        Forbidden: { description: "Signed in, but your role doesn't allow this.", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
      },
    },
  };
}

@Controller("openapi.json")
export class OpenApiController {
  private doc: unknown = null;
  constructor(private modules: ModulesContainer) {}
  @Public() @Get()
  spec() { return (this.doc ??= buildOpenApi(this.modules)); }
}
