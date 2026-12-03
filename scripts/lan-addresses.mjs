// Detects how other computers on the local network can reach this machine, so the dev
// server can allow exactly those hostnames (Next.js `allowedDevOrigins`) — never a
// wildcard. Used by next.config.ts (at dev-server start) and scripts/dev-lan.mjs.
import { execFileSync } from "node:child_process";
import os from "node:os";

const run = (cmd, args) => {
  try {
    return execFileSync(cmd, args, { encoding: "utf8", timeout: 1500, stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return "";
  }
};

/** The interface carrying the default route (the "active" network), e.g. en0. */
export function defaultRouteInterface() {
  if (process.platform === "darwin") return run("route", ["-n", "get", "default"]).match(/interface:\s*(\S+)/)?.[1] ?? null;
  if (process.platform === "linux") return run("ip", ["route", "show", "default"]).match(/\bdev\s+(\S+)/)?.[1] ?? null;
  return null;
}

/** The machine's Bonjour name (e.g. "my-computer.local"), which keeps working when the IP changes. */
export function bonjourHostname() {
  const local = process.platform === "darwin" ? run("scutil", ["--get", "LocalHostName"]).trim() : "";
  if (local) return `${local}.local`.toLowerCase();
  const host = os.hostname().toLowerCase();
  return host.endsWith(".local") ? host : null;
}

const isUsableIPv4 = (a) => a.family === "IPv4" && !a.internal && !a.address.startsWith("169.254.");

/**
 * Pure selection logic (unit-tested): the default-route interface's IPv4 addresses, or —
 * with no default route (e.g. an isolated network) — every non-internal, non-link-local
 * IPv4 address. VPN tunnels without a default route are not included.
 */
export function selectLanAddresses(interfaces, routeInterface) {
  const fromRoute = routeInterface ? (interfaces[routeInterface] ?? []).filter(isUsableIPv4).map((a) => a.address) : [];
  if (fromRoute.length) return fromRoute;
  return Object.values(interfaces).flat().filter(Boolean).filter(isUsableIPv4).map((a) => a.address);
}

/**
 * Extra hostnames from MRTA_DEV_ORIGINS (comma-separated). Patterns that would match
 * every host ("*", "**", or anything without a literal domain part) are rejected.
 */
export function parseExtraOrigins(value) {
  return (value ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/[:/].*$/, ""))
    .filter((s) => s && /[a-z0-9]/.test(s.replace(/\*+\.?/g, "")));
}

export function lanAddresses() {
  return selectLanAddresses(os.networkInterfaces(), defaultRouteInterface());
}

/** Hostnames for allowedDevOrigins: current LAN IPv4(s), the Bonjour name, and any extras. */
export function devOrigins(env = process.env) {
  return [...new Set([...lanAddresses(), bonjourHostname(), ...parseExtraOrigins(env.MRTA_DEV_ORIGINS)].filter(Boolean))];
}
