import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import {
  checkOutAsset,
  checkInAsset,
  transferAsset,
  retireAsset,
  markAssetInRepair,
  markAssetRepaired,
} from "@/server/services/assetService";

const VALID_ACTIONS = ["check-out", "check-in", "transfer", "retire", "repair", "repair-complete"] as const;

export const POST = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator();
  const { id } = await params;
  const body = await req.json().catch(() => ({}));
  const action = body.action as (typeof VALID_ACTIONS)[number];

  if (!VALID_ACTIONS.includes(action)) {
    return NextResponse.json({ error: `action must be one of: ${VALID_ACTIONS.join(", ")}` }, { status: 400 });
  }

  try {
    let asset;
    switch (action) {
      case "check-out":
        if (!body.employeeId) return NextResponse.json({ error: "employeeId is required" }, { status: 400 });
        asset = await checkOutAsset(id, body.employeeId, actor, body.notes);
        break;
      case "check-in":
        asset = await checkInAsset(id, actor, body.notes);
        break;
      case "transfer":
        if (!body.employeeId) return NextResponse.json({ error: "employeeId is required" }, { status: 400 });
        asset = await transferAsset(id, body.employeeId, actor, body.notes);
        break;
      case "retire":
        asset = await retireAsset(id, actor, body.notes);
        break;
      case "repair":
        if (!body.notes) return NextResponse.json({ error: "notes describing the fault are required" }, { status: 400 });
        asset = await markAssetInRepair(id, actor, body.notes);
        break;
      case "repair-complete":
        asset = await markAssetRepaired(id, actor, body.notes);
        break;
    }
    return NextResponse.json({ asset });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Action failed" }, { status: 400 });
  }
});
