import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { updateEmployee, deleteEmployee, moveToOU } from "@/server/services/employeeService";
import { accountStatus } from "@/server/services/accountPolicyService";

export const GET = withApiErrors(async (_req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  await requireOperator();
  const { id } = await params;

  const employee = await prisma.employee.findUnique({
    where: { id },
    include: {
      department: true,
      manager: { select: { id: true, displayName: true } },
      reports: { select: { id: true, displayName: true, jobTitle: true } },
      organizationalUnit: true,
      devices: { include: { asset: true } },
      assets: true,
      groupMemberships: { include: { group: true } },
      ticketsRequested: { orderBy: { createdAt: "desc" }, take: 25 },
      licenseAssignments: { include: { license: true } },
      signInLogs: { orderBy: { timestamp: "desc" }, take: 20 },
      entraRoles: { select: { id: true, roleName: true } },
    },
  });

  if (!employee) {
    return NextResponse.json({ error: "Employee not found" }, { status: 404 });
  }
  if (employee.deletedAt) {
    return NextResponse.json({ error: `${employee.displayName} was permanently deleted on ${employee.deletedAt.toLocaleDateString()}. The name is kept on historical tickets and logs only.` }, { status: 410 });
  }

  return NextResponse.json({ employee: { ...employee, accountStatus: await accountStatus(employee) } });
});

export const PATCH = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator();
  const { id } = await params;
  const body = await req.json();

  // A request that only moves the employee between OUs gets the dedicated ADUC
  // "move to OU" audit trail instead of the generic attribute-update message.
  const bodyKeys = Object.keys(body);
  if (bodyKeys.length === 1 && bodyKeys[0] === "organizationalUnitId" && body.organizationalUnitId) {
    const employee = await moveToOU(id, body.organizationalUnitId, actor);
    return NextResponse.json({ employee });
  }

  const employee = await updateEmployee(
    id,
    {
      jobTitle: body.jobTitle,
      departmentId: body.departmentId,
      managerId: body.managerId,
      organizationalUnitId: body.organizationalUnitId,
      officeLocation: body.officeLocation,
      phoneExtension: body.phoneExtension,
      employmentStatus: body.employmentStatus,
    },
    actor
  );

  return NextResponse.json({ employee });
});

export const DELETE = withApiErrors(async (_req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator("ADMIN");
  const { id } = await params;

  try {
    await deleteEmployee(id, actor);
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Delete failed" }, { status: 400 });
  }

  return NextResponse.json({ ok: true });
});
