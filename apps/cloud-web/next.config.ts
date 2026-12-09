import type { NextConfig } from "next";

// Phase 1 prototype: static export so it can be previewed anywhere.
// The production app (Phase 2+) drops `output: "export"` and talks to the NestJS API.
const config: NextConfig = {
  output: "export",
  transpilePackages: ["@sampmail/fluent-4d", "@sampmail/sampguide", "@sampmail/email-builder"],
  images: { unoptimized: true },
};

export default config;
