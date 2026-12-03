/**
 * The simulator's one password policy, used by every place a password is set: operator
 * accounts, the operator's own password change, portal account creation/reset, the
 * employee portal's password change (including first sign-in) and AD/Entra resets.
 * Pure, so the browser shows the same rules the server enforces.
 *
 * It only governs *new* passwords. Existing credentials are never re-validated, so
 * changing the policy never locks anyone out. Simulated environment only.
 */
export const PASSWORD_MIN_LENGTH = 8;

export interface PasswordRequirement {
  id: "length" | "upper" | "lower" | "number" | "special";
  label: string;
  test: (password: string) => boolean;
}

export const PASSWORD_REQUIREMENTS: PasswordRequirement[] = [
  { id: "length", label: `At least ${PASSWORD_MIN_LENGTH} characters`, test: (p) => [...p].length >= PASSWORD_MIN_LENGTH },
  { id: "upper", label: "One uppercase letter", test: (p) => /[A-Z]/.test(p) },
  { id: "lower", label: "One lowercase letter", test: (p) => /[a-z]/.test(p) },
  { id: "number", label: "One number", test: (p) => /\d/.test(p) },
  { id: "special", label: "One special character (e.g. ! @ # $ %)", test: (p) => /[^A-Za-z0-9\s]/.test(p) },
];

/** One-line summary for placeholders and help text. */
export const PASSWORD_POLICY_SUMMARY = `At least ${PASSWORD_MIN_LENGTH} characters, with an uppercase letter, a lowercase letter, a number and a special character.`;

export function checkPassword(password: string) {
  const results = PASSWORD_REQUIREMENTS.map((r) => ({ id: r.id, label: r.label, met: r.test(password) }));
  return { ok: results.every((r) => r.met), results, missing: results.filter((r) => !r.met) };
}

/** The error to show for a non-compliant password, naming every unmet rule; null when it complies. */
export function passwordPolicyError(password: string): string | null {
  const { ok, missing } = checkPassword(password);
  if (ok) return null;
  return `The password doesn't meet the requirements: ${missing.map((m) => m.label.replace(/ \(.*\)$/, "").toLowerCase()).join(", ")}.`;
}

export class PasswordPolicyError extends Error {}

/** Throws a PasswordPolicyError (message from passwordPolicyError) unless it complies. */
export function assertPasswordPolicy(password: string) {
  const e = passwordPolicyError(password ?? "");
  if (e) throw new PasswordPolicyError(e);
}
