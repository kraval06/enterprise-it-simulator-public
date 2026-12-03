import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { onboardEmployee, onboardingOptions } from "@/server/services/onboardingService";
import { org } from "@/lib/org";

export const GET = withApiErrors(async () => {
  await requireOperator();
  return NextResponse.json(await onboardingOptions());
});

/** Runs the guided onboarding flow; returns each step's outcome (200 even when a step fails). */
export const POST = withApiErrors(async (req: NextRequest) => {
  const actor = await requireOperator();
  const b = await req.json().catch(() => ({}));
  const computerAssetId = typeof b.computerAssetId === "string" && b.computerAssetId ? b.computerAssetId : b.laptopAssetId;
  for (const [k, v] of Object.entries({ firstName: b.firstName, lastName: b.lastName, jobTitle: b.jobTitle, departmentId: b.departmentId, licenseId: b.licenseId, computerAssetId, hostname: b.hostname })) {
    if (typeof v !== "string" || !v.trim()) return NextResponse.json({ error: `${k} is required` }, { status: 400 });
  }
  try {
    return NextResponse.json(
      await onboardEmployee(
        { firstName: b.firstName, lastName: b.lastName, jobTitle: b.jobTitle, departmentId: b.departmentId, managerId: b.managerId || null, officeLocation: b.officeLocation || `${org().shortName} Headquarters`, phoneExtension: b.phoneExtension || "", licenseId: b.licenseId, computerAssetId, reservationToken: typeof b.reservationToken === "string" ? b.reservationToken : null, hostname: b.hostname },
        actor
      )
    );
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Onboarding failed" }, { status: 400 });
  }
});
