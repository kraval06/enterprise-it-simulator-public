/**
 * Which backend serves the app (docs/migration). The default is the Spring Boot backend: the browser's /api/* calls are
 * rewritten to it (next.config.ts), and server components read through it too, forwarding the browser's cookies.
 * MRTA_BACKEND=legacy selects the legacy Prisma/SQLite route handlers, kept unchanged for rollback.
 * next.config.ts and src/instrumentation.ts apply the same rule.
 */
import { headers } from "next/headers";

export function legacyMode(): boolean {
  return (process.env.MRTA_BACKEND ?? "").trim().toLowerCase() === "legacy";
}

export function springMode(): boolean {
  return !legacyMode();
}

export function backendUrl(): string {
  return (process.env.MRTA_BACKEND_URL ?? "http://127.0.0.1:8080").replace(/\/$/, "");
}

export interface BackendResult<T> {
  status: number;
  body: T | null;
  /** Problem-document code (e.g. platform_unauthenticated, no_active_environment). */
  code: string | null;
}

/** GET from Spring as the current browser (cookies forwarded). Never throws for HTTP errors. */
export async function backendGet<T>(path: string): Promise<BackendResult<T>> {
  const cookie = (await headers()).get("cookie") ?? "";
  const res = await fetch(`${backendUrl()}${path}`, { headers: { cookie, accept: "application/json" }, cache: "no-store" });
  let json: unknown = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  const code = !res.ok && json && typeof json === "object" && "code" in json ? String((json as { code: unknown }).code) : null;
  return { status: res.status, body: res.ok ? (json as T) : null, code };
}
