import { NextRequest, NextResponse } from "next/server";
import { withApiErrors } from "@/lib/api";
import { requireEmployee } from "@/lib/portalAuth";
import { describeClassification } from "@/server/services/portalTicketService";

/** Preview for the submit form: which supported topic the report sounds like. Reads nothing private. */
export const POST = withApiErrors(async (req: NextRequest) => {
  await requireEmployee();
  const b = await req.json().catch(() => ({}));
  return NextResponse.json(describeClassification({ category: String(b.category ?? ""), shortDescription: String(b.shortDescription ?? ""), description: String(b.description ?? "") }));
});
