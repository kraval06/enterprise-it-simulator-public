import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { AccountLifecycleError, disableAccount, permanentDeletionImpact, permanentlyDeleteAccount, reactivateAccount } from "@/server/services/accountLifecycleService";

/**
 * Account lifecycle for staff and portal logins (admin only).
 *   GET  ?deleteIdentity=1                   what permanent deletion would change (writes nothing)
 *   POST { action: "disable" | "reactivate" }
 *   POST { action: "permanent-delete", deleteIdentity, confirmUsername }
 * "Remove Simulator Login" stays DELETE /api/operators/[id].
 */
export const GET = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator("ADMIN");
  const { id } = await params;
  try {
    return NextResponse.json(await permanentDeletionImpact(id, actor, req.nextUrl.searchParams.get("deleteIdentity") === "1"));
  } catch (err) {
    if (err instanceof AccountLifecycleError) return NextResponse.json({ error: err.message }, { status: 404 });
    throw err;
  }
});

export const POST = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator("ADMIN");
  const { id } = await params;
  const b = await req.json().catch(() => ({}));
  try {
    switch (b.action) {
      case "disable":
        return NextResponse.json(await disableAccount(id, actor));
      case "reactivate":
        return NextResponse.json(await reactivateAccount(id, actor));
      case "permanent-delete":
        return NextResponse.json(await permanentlyDeleteAccount(id, actor, { deleteIdentity: b.deleteIdentity === true, confirmUsername: String(b.confirmUsername ?? "") }));
      default:
        return NextResponse.json({ error: "Unknown action" }, { status: 400 });
    }
  } catch (err) {
    // The last-administrator guard throws a plain Error from operatorService.
    if (err instanceof AccountLifecycleError || (err instanceof Error && /last administrator/.test(err.message))) return NextResponse.json({ error: err.message }, { status: 409 });
    throw err;
  }
});
