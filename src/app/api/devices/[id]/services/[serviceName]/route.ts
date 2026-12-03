import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { setServiceStatus, setServiceStartType } from "@/server/services/deviceService";

/** { status: "Running" | "Stopped" } and/or { startType: "Automatic" | "Manual" | "Disabled" }. */
export const PATCH = withApiErrors(
  async (req: NextRequest, { params }: { params: Promise<{ id: string; serviceName: string }> }) => {
    const actor = await requireOperator();
    const { id, serviceName } = await params;
    const body = await req.json();

    if (body.status === undefined && body.startType === undefined) return NextResponse.json({ error: "status or startType is required" }, { status: 400 });
    if (body.status !== undefined && body.status !== "Running" && body.status !== "Stopped") {
      return NextResponse.json({ error: 'status must be "Running" or "Stopped"' }, { status: 400 });
    }
    if (body.startType !== undefined && !["Automatic", "Manual", "Disabled"].includes(body.startType)) {
      return NextResponse.json({ error: 'startType must be "Automatic", "Manual" or "Disabled"' }, { status: 400 });
    }

    try {
      // Startup type first, so "set Automatic and start" works in one request.
      let service = body.startType ? await setServiceStartType(id, serviceName, body.startType, actor) : null;
      if (body.status) service = await setServiceStatus(id, serviceName, body.status, actor);
      return NextResponse.json({ service });
    } catch (err) {
      return NextResponse.json({ error: err instanceof Error ? err.message : "Update failed" }, { status: 400 });
    }
  }
);
