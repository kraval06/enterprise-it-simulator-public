import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { AssignmentError, autofillComputerName, availabilitySummary, releaseReservation, reserveNextComputer, reserveSpecificComputer, type ComputerKind } from "@/server/services/computerAssignmentService";

const kindOf = (v: unknown): ComputerKind | null => (v === "LAPTOP" || v === "DESKTOP" ? v : null);

/** Eligible computers in storage, per kind. */
export const GET = withApiErrors(async () => {
  await requireOperator();
  return NextResponse.json({ available: await availabilitySummary() });
});

/**
 * Onboarding computer actions:
 *  { action: "auto-assign", kind, releaseToken? }   reserve the best eligible laptop/desktop
 *  { action: "reserve", assetId, releaseToken? }    reserve a specific eligible computer
 *  { action: "autofill-name", kind, token? }        next unused computer name (held on the reservation)
 *  { action: "release", token }                      cancel: return the computer to the pool
 */
export const POST = withApiErrors(async (req: NextRequest) => {
  const actor = await requireOperator();
  const b = await req.json().catch(() => ({}));
  try {
    switch (b.action) {
      case "auto-assign": {
        const kind = kindOf(b.kind);
        if (!kind) return NextResponse.json({ error: "kind must be LAPTOP or DESKTOP" }, { status: 400 });
        const reservation = await reserveNextComputer(kind, actor, { releaseToken: b.releaseToken ?? null });
        if (!reservation) {
          const label = kind === "LAPTOP" ? "laptop" : "desktop";
          return NextResponse.json({ reservation: null, message: `No eligible ${label} is in storage. Every ${label} is assigned, reserved, in repair, retired or in poor condition. Receive or prepare a new ${label} in Asset Management, then try again.` });
        }
        return NextResponse.json({ reservation });
      }
      case "reserve":
        if (typeof b.assetId !== "string") return NextResponse.json({ error: "assetId is required" }, { status: 400 });
        return NextResponse.json({ reservation: await reserveSpecificComputer(b.assetId, actor, { releaseToken: b.releaseToken ?? null }) });
      case "autofill-name": {
        const kind = kindOf(b.kind);
        if (!kind) return NextResponse.json({ error: "kind must be LAPTOP or DESKTOP" }, { status: 400 });
        return NextResponse.json(await autofillComputerName(kind, actor, b.token ?? null));
      }
      case "release":
        if (typeof b.token !== "string") return NextResponse.json({ error: "token is required" }, { status: 400 });
        return NextResponse.json(await releaseReservation(b.token, actor));
      default:
        return NextResponse.json({ error: "Unknown action" }, { status: 400 });
    }
  } catch (err) {
    if (err instanceof AssignmentError) return NextResponse.json({ error: err.message }, { status: 409 });
    throw err;
  }
});
