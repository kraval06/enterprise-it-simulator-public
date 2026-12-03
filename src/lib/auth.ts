import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { backendGet, springMode } from "@/lib/backend";
import { SignJWT, jwtVerify } from "jose";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/prisma";
import type { Operator, OperatorRole, Session } from "@prisma/client";

const COOKIE_NAME = "mrta_session";
const SESSION_TTL_MS = 1000 * 60 * 60 * 12; // 12 hours

function getSecret() {
  const secret = process.env.AUTH_SECRET;
  if (!secret) throw new Error("AUTH_SECRET is not set");
  return new TextEncoder().encode(secret);
}

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, 10);
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}

/** Creates a persisted Session row + signed JWT cookie referencing it. */
export async function createSessionForOperator(operatorId: string) {
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
  const session = await prisma.session.create({
    data: { operatorId, expiresAt },
  });

  const token = await new SignJWT({ sid: session.id, operatorId })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime(Math.floor(expiresAt.getTime() / 1000))
    .sign(getSecret());

  const cookieStore = await cookies();
  cookieStore.set(COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    expires: expiresAt,
    path: "/",
  });

  return session;
}

export async function destroyCurrentSession() {
  const cookieStore = await cookies();
  const token = cookieStore.get(COOKIE_NAME)?.value;
  cookieStore.delete(COOKIE_NAME);
  if (!token) return;
  try {
    const { payload } = await jwtVerify(token, getSecret());
    const sid = payload.sid as string | undefined;
    if (sid) {
      await prisma.session.delete({ where: { id: sid } }).catch(() => undefined);
    }
  } catch {
    // ignore malformed/expired tokens on logout
  }
}

/** The id of the signed-in Session row (from the cookie), or null. */
export async function currentSessionId(): Promise<string | null> {
  const token = (await cookies()).get(COOKIE_NAME)?.value;
  if (!token) return null;
  try {
    return ((await jwtVerify(token, getSecret())).payload.sid as string | undefined) ?? null;
  } catch {
    return null;
  }
}

/** Resolves the current Operator from the session cookie, or null if unauthenticated. */
export async function getCurrentOperator(): Promise<Operator | null> {
  if (springMode()) return springCurrentOperator();
  return (await getCurrentSession())?.operator ?? null;
}

/**
 * Spring mode: the simulated operator signed in to the active environment, read from the
 * backend. No platform sign-in → the platform sign-in page; no active environment → the
 * environment picker. Pages only read id/username/displayName/role.
 */
async function springCurrentOperator(): Promise<Operator | null> {
  const r = await backendGet<{ operator: { id: string; username: string; displayName: string; role: OperatorRole } | null }>("/api/v1/sim/auth/me");
  if (r.code === "platform_unauthenticated") redirect("/platform/login");
  if (r.code === "no_active_environment" || r.code === "environment_not_ready") redirect("/platform");
  if (r.status !== 200 || !r.body) throw new Error(`Backend unavailable (${r.status})`);
  return r.body.operator as Operator | null;
}

/** The current Session row with its Operator, or null. */
export async function getCurrentSession(): Promise<(Session & { operator: Operator }) | null> {
  const cookieStore = await cookies();
  const token = cookieStore.get(COOKIE_NAME)?.value;
  if (!token) return null;

  try {
    const { payload } = await jwtVerify(token, getSecret());
    const sid = payload.sid as string | undefined;
    if (!sid) return null;

    const session = await prisma.session.findUnique({
      where: { id: sid },
      include: { operator: true },
    });

    if (!session || session.expiresAt.getTime() < Date.now()) {
      return null;
    }
    // A disabled or deleted account has no valid session, whatever the cookie says.
    if (session.operator.disabledAt || session.operator.deletedAt) return null;

    return session;
  } catch {
    return null;
  }
}

export class AuthError extends Error {
  status: number;
  constructor(message: string, status = 401) {
    super(message);
    this.status = status;
  }
}

/**
 * Who may call a staff route. Every staff route needs ADMIN or TECHNICIAN; an EMPLOYEE
 * (self-service portal) account is never staff, whatever role is asked for. Pure, so the
 * rule is unit-tested directly.
 */
export function staffAccessDenial(operator: Pick<Operator, "role" | "username">, role?: OperatorRole): { message: string; audit: string } | null {
  if (operator.role === "EMPLOYEE") return { message: "This account can only use the self-service portal.", audit: `Employee portal account ${operator.username} attempted a staff operation` };
  if (role === "ADMIN" && operator.role !== "ADMIN") return { message: "Administrator privileges required", audit: `Technician ${operator.username} attempted an admin-only operation` };
  return null;
}

/** Staff routes: throws AuthError(401) if not logged in, AuthError(403) if the role isn't allowed. */
export async function requireOperator(role?: Exclude<OperatorRole, "EMPLOYEE">): Promise<Operator> {
  const operator = await getCurrentOperator();
  if (!operator) {
    throw new AuthError("Not authenticated", 401);
  }
  const denial = staffAccessDenial(operator, role);
  if (denial) {
    await prisma.auditEvent.create({
      data: { actorId: operator.id, actorName: operator.displayName, action: "PERMISSION_DENIED", targetType: "Authorization", details: denial.audit, success: false },
    });
    throw new AuthError(denial.message, 403);
  }
  return operator;
}
