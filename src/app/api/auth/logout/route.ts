import { NextResponse } from "next/server";
import { destroyCurrentSession } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";

export const POST = withApiErrors(async () => {
  await destroyCurrentSession();
  return NextResponse.json({ ok: true });
});
