import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { verifyPassword, createSessionForOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { loginRefused } from "@/lib/loginPolicy";
import { authenticatePortalLogin } from "@/server/services/portalService";

export const POST = withApiErrors(async (req: NextRequest) => {
  const body = await req.json();
  const { username, password } = body as { username?: string; password?: string };

  if (!username || !password) {
    return NextResponse.json({ error: "Username and password are required" }, { status: 400 });
  }

  const operator = await prisma.operator.findUnique({ where: { username }, include: { staffEmployee: { select: { employmentStatus: true } } } });
  // Archived (removed/deleted), disabled, system and offboarded-staff logins: src/lib/loginPolicy.ts.
  if (!operator || loginRefused(operator)) {
    return NextResponse.json({ error: "Invalid credentials" }, { status: 401 });
  }

  if (operator.role === "EMPLOYEE") {
    // Employee portal logins are gated by the employee's real AD/Entra account state.
    const result = await authenticatePortalLogin(operator, password);
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
  } else if (!(await verifyPassword(password, operator.passwordHash))) {
    return NextResponse.json({ error: "Invalid credentials" }, { status: 401 });
  }

  await createSessionForOperator(operator.id);

  return NextResponse.json({
    operator: { id: operator.id, username: operator.username, displayName: operator.displayName, role: operator.role },
    redirect: operator.role === "EMPLOYEE" ? "/portal" : "/desktop?start=1",
  });
});
