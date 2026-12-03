import type { NextConfig } from "next";
import { PHASE_DEVELOPMENT_SERVER } from "next/constants";
import { devOrigins } from "./scripts/lan-addresses.mjs";

// Which backend serves /api (same rule as src/lib/backend.ts and src/instrumentation.ts): the Spring Boot backend by
// default; MRTA_BACKEND=legacy selects the old Next.js route handlers on Prisma/SQLite (kept for rollback).
const backendSetting = (process.env.MRTA_BACKEND ?? "").trim().toLowerCase();
if (!["", "spring", "legacy"].includes(backendSetting)) {
  throw new Error(`MRTA_BACKEND must be "spring" (the default) or "legacy", not "${process.env.MRTA_BACKEND}"`);
}
const LEGACY = backendSetting === "legacy";

const nextConfig: NextConfig = {
  // The /api rewrites are baked into a build, so each backend builds into its own directory and both stay usable:
  // Spring in .next, legacy in .next-legacy (MRTA_NEXT_DIST_DIR overrides).
  distDir: process.env.MRTA_NEXT_DIST_DIR || (LEGACY ? ".next-legacy" : ".next"),
  // The container image (Dockerfile.frontend) runs the self-contained server; local builds are unchanged.
  ...(process.env.MRTA_NEXT_STANDALONE === "1" ? { output: "standalone" as const } : {}),
  // This app is a fully dynamic, session-authenticated admin console — no static/ISR caching.
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

// Spring (the default): every /api call goes to the Spring Boot backend (src/lib/backend.ts).
// The platform API (/api/v1/...) passes through as is; the existing UI's /api/<x> becomes
// /api/v1/sim/<x>, which Spring runs against the session's active training environment.
// MRTA_BACKEND=legacy: the legacy Next.js route handlers (Prisma/SQLite) serve /api, unchanged.
if (!LEGACY) {
  const backend = (process.env.MRTA_BACKEND_URL ?? "http://127.0.0.1:8080").replace(/\/$/, "");
  nextConfig.rewrites = async () => ({
    beforeFiles: [
      { source: "/api/v1/:path*", destination: `${backend}/api/v1/:path*` },
      { source: "/api/:path((?!v1/).*)", destination: `${backend}/api/v1/sim/:path` },
    ],
    afterFiles: [],
    fallback: [],
  });
}

export default function config(phase: string): NextConfig {
  if (phase !== PHASE_DEVELOPMENT_SERVER) return nextConfig;
  // Next.js blocks dev-only assets (/_next, HMR) for any host other than localhost and the
  // bind address, so a browser on another computer would load a page that never
  // hydrates. Allow exactly this machine's current network address(es) and its Bonjour
  // name — detected each time the dev server starts (scripts/dev-lan.mjs restarts it on
  // a network change), so nothing here needs editing when the Wi-Fi changes.
  return { ...nextConfig, allowedDevOrigins: devOrigins() };
}
