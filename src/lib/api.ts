import { NextResponse } from "next/server";
import { AuthError } from "@/lib/auth";

/**
 * Wraps an API route handler, translating AuthError and unexpected errors into JSON
 * responses. After every state-changing request (anything but GET/HEAD) it runs the
 * ticket lifecycle sweep, so fixing an issue in any console — ADUC, Intune, Remote
 * Desktop, PowerShell — moves its ticket to Resolved before the response returns. That
 * makes "every mutation goes through an API route" the event source for automatic
 * resolution, with no per-action wiring to forget.
 */
export function withApiErrors<T extends unknown[]>(
  handler: (...args: T) => Promise<NextResponse>
) {
  return async (...args: T): Promise<NextResponse> => {
    try {
      const response = await handler(...args);
      const method = (args[0] as Request | undefined)?.method;
      if (method && method !== "GET" && method !== "HEAD") {
        try {
          const { runLifecycleSweep } = await import("@/server/services/ticketLifecycleService");
          const { processAdminActions } = await import("@/server/services/mistakeService");
          const { projectTicketEvents } = await import("@/server/services/ticketEventService");
          await processAdminActions();
          await runLifecycleSweep();
          await projectTicketEvents();
        } catch (err) {
          console.error("[lifecycle] sweep after request failed:", err);
        }
      }
      return response;
    } catch (err) {
      if (err instanceof AuthError) {
        return NextResponse.json({ error: err.message }, { status: err.status });
      }
      // Service errors that carry an HTTP status (validation, permission, conflict) are expected.
      const status = (err as { status?: unknown })?.status;
      if (err instanceof Error && typeof status === "number" && status >= 400 && status < 500) {
        const extra = err as Error & { winCode?: number | null; detail?: string | null };
        return NextResponse.json({ error: err.message, ...(extra.winCode != null ? { winCode: extra.winCode } : {}), ...(extra.detail ? { detail: extra.detail } : {}) }, { status });
      }
      console.error(err);
      const message = err instanceof Error ? err.message : "Internal server error";
      return NextResponse.json({ error: message }, { status: 500 });
    }
  };
}
