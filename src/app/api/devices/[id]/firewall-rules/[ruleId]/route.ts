import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { prisma } from "@/lib/prisma";
import { setFirewallRuleEnabled } from "@/server/services/firewallService";

export const PATCH = withApiErrors(
  async (req: NextRequest, { params }: { params: Promise<{ id: string; ruleId: string }> }) => {
    const actor = await requireOperator();
    const { id, ruleId } = await params;
    const body = await req.json();

    if (typeof body.enabled !== "boolean") {
      return NextResponse.json({ error: "enabled must be a boolean" }, { status: 400 });
    }

    const rule = await prisma.firewallRule.findUnique({ where: { id: ruleId } });
    if (!rule || rule.deviceId !== id) {
      return NextResponse.json({ error: "Firewall rule not found on this device" }, { status: 404 });
    }

    try {
      const updated = await setFirewallRuleEnabled(id, rule.name, body.enabled, actor);
      return NextResponse.json({ rule: updated });
    } catch (err) {
      return NextResponse.json({ error: err instanceof Error ? err.message : "Update failed" }, { status: 400 });
    }
  }
);
