import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { evaluateSignIn } from "@/server/services/entraAccessService";

/** Conditional Access "What If": { employeeId, appId, deviceId? } — evaluates, never logs a sign-in. */
export const POST = withApiErrors(async (req: NextRequest) => {
  await requireOperator();
  const body = await req.json().catch(() => ({}));
  if (!body.employeeId || !body.appId) return NextResponse.json({ error: "employeeId and appId are required" }, { status: 400 });
  try {
    return NextResponse.json({ evaluation: await evaluateSignIn(String(body.employeeId), String(body.appId), body.deviceId ? String(body.deviceId) : null) });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Request failed" }, { status: 400 });
  }
});
