import type { NextConfig } from "next";

// Static export: the web app is plain files served by any web server (apps/cloud-web/Dockerfile uses nginx).
// With NEXT_PUBLIC_SAMPMAIL_API_URL set at build time it talks to the SampMail API; without it, it's the labelled prototype.
const config: NextConfig = {
  output: "export",
  transpilePackages: ["@sampmail/fluent-4d", "@sampmail/sampguide", "@sampmail/email-builder"],
  images: { unoptimized: true },
};

export default config;
