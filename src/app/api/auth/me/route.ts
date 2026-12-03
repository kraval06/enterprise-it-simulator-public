import { NextResponse } from "next/server";
import { getCurrentOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";

export const GET = withApiErrors(async () => {
  const operator = await getCurrentOperator();
  if (!operator) {
    return NextResponse.json({ operator: null }, { status: 200 });
  }
  return NextResponse.json({
    operator: { id: operator.id, username: operator.username, displayName: operator.displayName, role: operator.role },
  });
});
