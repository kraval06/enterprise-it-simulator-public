import type { Operator } from "@prisma/client";

/**
 * Whether a login may even attempt sign-in (before the password is checked). Refused:
 * unknown, archived (removed / permanently deleted), disabled, the System Monitoring
 * pseudo-account, and staff logins whose employee was offboarded. Refusals all look like
 * "Invalid credentials" to the caller, so account state isn't disclosed.
 */
export function loginRefused(operator: (Pick<Operator, "deletedAt" | "disabledAt" | "isSystem"> & { staffEmployee?: { employmentStatus: string } | null }) | null): boolean {
  return !operator || !!operator.deletedAt || !!operator.disabledAt || operator.isSystem || operator.staffEmployee?.employmentStatus === "TERMINATED";
}
