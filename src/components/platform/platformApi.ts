"use client";

/** Small client for the platform API (/api/v1/*). CSRF is added by SpringFetchBridge. */
export interface Me {
  accountId: string;
  /** null for a guest demo (a guest has no address). */
  email: string | null;
  displayName: string;
  role: "TRAINEE" | "PLATFORM_ADMIN" | "GUEST";
  activeEnvironmentId: string | null;
  emailVerified: boolean;
  /** A temporary "Try Guest Demo" account: deleted, with its environment, at expiresAt. */
  guest: boolean;
  expiresAt: string | null;
  /** Registered accounts: the last qualifying activity (UTC). */
  lastActivityAt: string | null;
  retention: Retention | null;
}

/** How the inactivity policy applies to this account. */
export interface Retention {
  inactivityDays: number;
  applies: boolean;
  /** Why it doesn't: platform_admin, protected (imported developer data), not_yet_applied (account from before the policy). */
  exemptReason: string | null;
  /** When the account is deleted if there's no activity before then. */
  deletionAfter: string | null;
}

export interface Environment {
  id: string;
  name: string;
  /** TRAINEE: provisioned from the baseline. DEVELOPER: imported from an existing simulator database. */
  kind: "TRAINEE" | "DEVELOPER" | "TEMPLATE";
  status: "PROVISIONING" | "READY" | "FAILED" | "RESTORING" | "DELETING";
  provisioningStep: string | null;
  provisioningError: string | null;
  createdAt: string;
  lastActivityAt: string | null;
}

export interface Snapshot {
  id: string;
  environmentId: string;
  kind: "MANUAL" | "SAFETY";
  name: string;
  description: string | null;
  schemaVersion: string;
  rowCount: number;
  sizeBytes: number;
  createdAt: string;
}

export interface SimAdminStatus {
  username: string;
  displayName: string;
  passwordSet: boolean;
  signInAllowed: boolean;
}

export class ApiError extends Error {
  constructor(public status: number, message: string, public code?: string) {
    super(message);
  }
}

export async function api<T>(path: string, init?: { method?: string; body?: unknown }): Promise<T> {
  const res = await fetch(`/api/v1${path}`, {
    method: init?.method ?? "GET",
    headers: init?.body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
    credentials: "same-origin",
  });
  if (res.status === 204) return undefined as T;
  const json = await res.json().catch(() => null);
  if (!res.ok) {
    const fields = json?.fields ? Object.values(json.fields as Record<string, string>).join(" ") : "";
    throw new ApiError(res.status, fields || json?.error || json?.detail || `Request failed (${res.status})`, json?.code);
  }
  return json as T;
}

/**
 * A full page load, on purpose: crossing between the platform and the simulator changes the
 * session (sign-in, active environment), and the root layout must re-read the organization's
 * branding on the server. Client-side navigation would keep the previous environment's state.
 */
export function hardNavigate(path: string) {
  window.location.assign(path);
}

/** The simulated organization's identity (environment customization). */
export interface OrgIdentity {
  name: string;
  shortName: string;
  emailDomain: string;
  adDomain: string;
  hostnamePrefix: string;
  serviceDeskName: string;
  portalName: string;
}

export interface CustomizationPlan {
  from: OrgIdentity & { revision: number };
  to: OrgIdentity;
  noop: boolean;
  conflicts: string[];
  notMigrated: string[];
  counts: Record<string, number>;
  hostRenames: Record<string, string>;
  changes: { model: string; id: string; field: string; from: string; to: string }[];
  ticketNotes: { ticketId: string; number: string; mappings: [string, string][] }[];
  historyKept: Record<string, number>;
}

export interface CustomizationResult {
  plan: CustomizationPlan;
  migrationId: string;
  verification: string[];
}

export interface AdminAccount {
  id: string;
  email: string;
  displayName: string;
  role: "TRAINEE" | "PLATFORM_ADMIN";
  emailVerified: boolean;
  disabled: boolean;
  createdAt: string;
  environments: number;
  snapshotBytes: number;
  lastSignIn: string | null;
  /** Last qualifying activity, and whether the inactivity policy applies (retentionAppliesFrom set, not exempt). */
  lastActivity: string | null;
  retentionAppliesFrom: string | null;
  retentionExempt: boolean;
}

export interface AdminOverview {
  accounts: number;
  admins: number;
  unverified: number;
  disabled: number;
  environmentsByStatus: Record<string, number>;
  snapshots: number;
  snapshotBytes: number;
  mailPending: number;
  mailFailed: number;
  smtpConfigured: boolean;
  /** Live guest demos (a count only; guests aren't listed). */
  guests: number;
}
