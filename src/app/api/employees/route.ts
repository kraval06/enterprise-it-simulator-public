import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { createEmployee, searchEmployees } from "@/server/services/employeeService";

export const GET = withApiErrors(async (req: NextRequest) => {
  await requireOperator();
  const { searchParams } = new URL(req.url);
  const q = searchParams.get("q")?.trim();
  const departmentId = searchParams.get("departmentId") ?? undefined;
  const organizationalUnitId = searchParams.get("organizationalUnitId") ?? undefined;
  const status = searchParams.get("status") ?? undefined;

  const employees = await searchEmployees({
    q,
    departmentId,
    organizationalUnitId,
    status: status as "ACTIVE" | "ON_LEAVE" | "TERMINATED" | undefined,
  });

  return NextResponse.json({ employees });
});

export const POST = withApiErrors(async (req: NextRequest) => {
  const actor = await requireOperator();
  const body = await req.json();

  if (!body.firstName || !body.lastName || !body.jobTitle || !body.officeLocation) {
    return NextResponse.json(
      { error: "firstName, lastName, jobTitle, and officeLocation are required" },
      { status: 400 }
    );
  }

  const employee = await createEmployee(
    {
      firstName: body.firstName,
      lastName: body.lastName,
      jobTitle: body.jobTitle,
      departmentId: body.departmentId ?? null,
      managerId: body.managerId ?? null,
      organizationalUnitId: body.organizationalUnitId ?? null,
      officeLocation: body.officeLocation,
      phoneExtension: body.phoneExtension ?? "0000",
    },
    actor
  );

  return NextResponse.json({ employee }, { status: 201 });
});
