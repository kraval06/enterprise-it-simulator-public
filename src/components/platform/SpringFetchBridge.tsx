"use client";

/**
 * Spring mode only (mounted by the root layout). Spring Security requires a CSRF token on
 * every state-changing request (double-submit: the XSRF-TOKEN cookie echoed in the
 * X-XSRF-TOKEN header). The existing UI calls fetch("/api/...") from ~70 components, so
 * instead of editing each, fetch is wrapped once: same-origin /api requests that change
 * state get the header. It also sends the browser to the platform pages when Spring says
 * there's no platform sign-in or no active environment.
 *
 * Installed at module load (before any component effect can call fetch).
 */
const SAFE = new Set(["GET", "HEAD", "OPTIONS", "TRACE"]);

function readCookie(name: string): string | null {
  const m = document.cookie.split("; ").find((c) => c.startsWith(`${name}=`));
  return m ? decodeURIComponent(m.slice(name.length + 1)) : null;
}

function install() {
  const w = window as unknown as { __mrtaFetchBridge?: boolean };
  if (w.__mrtaFetchBridge) return;
  w.__mrtaFetchBridge = true;
  const original = window.fetch.bind(window);

  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw, window.location.href);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const ours = url.origin === window.location.origin && url.pathname.startsWith("/api/");
    if (ours && !SAFE.has(method)) {
      let token = readCookie("XSRF-TOKEN");
      if (!token) {
        await original("/api/v1/auth/csrf", { credentials: "same-origin" });
        token = readCookie("XSRF-TOKEN");
      }
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      if (token) headers.set("X-XSRF-TOKEN", token);
      init = { ...init, headers };
    }
    const res = await original(input, init);
    if (ours && (res.status === 401 || res.status === 409) && !url.pathname.startsWith("/api/v1/")) {
      const code = await res
        .clone()
        .json()
        .then((j: { code?: string }) => j?.code)
        .catch(() => undefined);
      // Full page loads on purpose: the session changed under the app (see hardNavigate in platformApi.ts).
      // eslint-disable-next-line @next/next/no-location-assign-relative-destination
      if (code === "platform_unauthenticated") window.location.assign("/platform/login");
      // eslint-disable-next-line @next/next/no-location-assign-relative-destination
      else if (code === "no_active_environment") window.location.assign("/platform");
    }
    return res;
  };
}

if (typeof window !== "undefined") install();

export default function SpringFetchBridge() {
  return null;
}
