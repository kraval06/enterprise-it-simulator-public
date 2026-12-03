import { NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { generateNow } from "@/lib/ticketGeneratorScheduler";

export const POST = withApiErrors(async () => {
  const actor = await requireOperator("ADMIN");
  const ticket = await generateNow(actor);
  if (!ticket) {
    return NextResponse.json(
      { ok: false, message: "No eligible scenario right now — every fault precondition is already broken or there's no matching employee/device/asset available. Try again shortly." },
      { status: 200 }
    );
  }
  return NextResponse.json({ ok: true, ticket });
});
