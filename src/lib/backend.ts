/**
 * Which backend serves the app (docs/migration). The default is the Spring Boot backend: the browser's /api/* calls are
 * rewritten to it (next.config.ts), and server components read through it too, forwarding the browser's cookies.
 * MRTA_BACKEND=legacy selects the legacy Prisma/SQLite route handlers, kept unchanged for rollback.
 * next.config.ts and src/instrumentation.ts apply the same rule.
 */
import { headers } from "next/headers";
import { redirect } from "next/navigation";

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

/** Where the browser is sent when the backend can't be reached at all (src/app/backend-unavailable). */
export const BACKEND_UNAVAILABLE_PATH = "/backend-unavailable";

/**
 * GET from Spring as the current browser (cookies forwarded). Never throws for HTTP errors. When the backend can't be
 * reached (not started, still starting, wrong MRTA_BACKEND_URL), a page render is redirected to an explanation instead of
 * crashing; with `{ soft: true }` (the root layout, optional lookups) it answers status 503 / code backend_unreachable.
 */
export async function backendGet<T>(path: string, options: { soft?: boolean } = {}): Promise<BackendResult<T>> {
  const cookie = (await headers()).get("cookie") ?? "";
  let res: Response;
  try {
    res = await fetch(`${backendUrl()}${path}`, { headers: { cookie, accept: "application/json" }, cache: "no-store" });
  } catch {
    if (options.soft) return { status: 503, body: null, code: "backend_unreachable" };
    redirect(BACKEND_UNAVAILABLE_PATH);
  }
  let json: unknown = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  const code = !res.ok && json && typeof json === "object" && "code" in json ? String((json as { code: unknown }).code) : null;
  return { status: res.status, body: res.ok ? (json as T) : null, code };
}

/**
 * Development mail aids the backend has switched on (null in production, where it answers 404): the local link opener
 * (mrta.mail.local-links) and the development outbox. Both are URLs on the backend itself that only a browser on that
 * computer can open; the frontend never fetches mail (it would relay it to whoever loaded the page, LAN devices included).
 */
export interface DevMailHelp {
  localLinkUrl: string | null;
  outboxUrl: string | null;
}

export async function devMailHelp(): Promise<DevMailHelp | null> {
  try {
    const r = await backendGet<DevMailHelp>("/api/v1/dev/mail-help", { soft: true });
    return r.status === 200 && r.body ? r.body : null;
  } catch {
    return null;
  }
}
