import { revokeSessions } from "@/server/services/entraAccessService";
import { setAccountExpiration, setPasswordNeverExpires } from "@/server/services/accountPolicyService";
import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { logAudit } from "@/lib/audit";
import { simulateSyncLatency, simulatedSyncFailed } from "@/lib/simulatedLatency";
import {
  setAdEnabled,
  unlockAdAccount,
  resetAdPassword,
  manualEntraSync,
  setMfaRegistered,
  setSignInBlocked,
} from "@/server/services/employeeService";

const VALID_ACTIONS = [
  "revoke-sessions",
  "set-account-expiration",
  "set-password-never-expires",
  "disable",
  "enable",
  "unlock",
  "reset-password",
  "sync-entra",
  "require-mfa-reregistration",
  "mark-mfa-registered",
  "block-signin",
  "unblock-signin",
] as const;

export const POST = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator();
  const { id } = await params;
  const body = await req.json().catch(() => ({}));
  const action = body.action as (typeof VALID_ACTIONS)[number];

  if (!VALID_ACTIONS.includes(action)) {
    return NextResponse.json({ error: `action must be one of: ${VALID_ACTIONS.join(", ")}` }, { status: 400 });
  }

  let employee;
  switch (action) {
    case "disable":
      employee = await setAdEnabled(id, false, actor);
      break;
    case "enable":
      employee = await setAdEnabled(id, true, actor);
      break;
    case "unlock":
      employee = await unlockAdAccount(id, actor);
      break;
    case "reset-password": {
      // The reset dialog always sends the new password; it's validated against the shared policy.
      if (typeof body.password !== "string" || !body.password) return NextResponse.json({ error: "Enter the new password." }, { status: 400 });
      try {
        employee = await resetAdPassword(id, actor, body.password);
      } catch (err) {
        return NextResponse.json({ error: err instanceof Error ? err.message : "Password reset failed" }, { status: 400 });
      }
      break;
    }
    case "sync-entra": {
      // Simulated Entra Connect latency/failure (spec section 18) -- deliberately at
      // this API boundary, not inside manualEntraSync() itself; see simulatedLatency.ts.
      await simulateSyncLatency();
      if (simulatedSyncFailed()) {
        await logAudit({
          actor,
          action: "ENTRA_MANUAL_SYNC",
          targetType: "Employee",
          targetId: id,
          details: "Entra Connect sync failed: connector reported a transient error (simulated)",
          success: false,
        });
        return NextResponse.json(
          { error: "Entra Connect sync failed: the connector reported a transient error. Try again." },
          { status: 502 }
        );
      }
      employee = await manualEntraSync(id, actor);
      break;
    }
    case "require-mfa-reregistration":
      employee = await setMfaRegistered(id, false, actor);
      break;
    case "mark-mfa-registered":
      employee = await setMfaRegistered(id, true, actor);
      break;
    case "block-signin":
      employee = await setSignInBlocked(id, true, actor);
      break;
    case "unblock-signin":
      employee = await setSignInBlocked(id, false, actor);
      break;
    case "set-account-expiration": {
      if (body.expires === null) {
        employee = await setAccountExpiration(id, null, actor);
        break;
      }
      const day = typeof body.expires === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.expires) ? new Date(`${body.expires}T23:59:59`) : null;
      if (!day || Number.isNaN(day.getTime())) return NextResponse.json({ error: "expires must be a YYYY-MM-DD date or null (never)" }, { status: 400 });
      employee = await setAccountExpiration(id, day, actor);
      break;
    }
    case "revoke-sessions":
      employee = await revokeSessions(id, actor);
      break;
    case "set-password-never-expires":
      if (typeof body.value !== "boolean") return NextResponse.json({ error: "value must be a boolean" }, { status: 400 });
      employee = await setPasswordNeverExpires(id, body.value, actor);
      break;
  }

  return NextResponse.json({ employee });
});
