/**
 * How risky each audited administrative action is. Pure, so the confirmation dialog, the
 * mistake engine and the tests share one definition. Anything not listed is read-only
 * or routine, and never counts against the technician.
 */
export type RiskLevel = "LOW" | "MEDIUM" | "HIGH";

export const ACTION_RISK: Record<string, RiskLevel> = {
  // High: can take someone or something out of service, or change who can access what.
  DISABLE_AD_ACCOUNT: "HIGH",
  RESET_PASSWORD: "HIGH",
  REMOVE_GROUP_MEMBER: "HIGH",
  ADD_GROUP_MEMBER: "HIGH",
  DELETE_GROUP: "HIGH",
  DELETE_EMPLOYEE: "HIGH",
  LINK_GPO: "HIGH",
  UNLINK_GPO: "HIGH",
  DEVICE_NETWORK_ADAPTER: "HIGH",
  DEVICE_DNS_CHANGE: "HIGH",
  DEVICE_IP_CONFIG: "HIGH",
  DEVICE_DRIVER_UNINSTALL: "HIGH",
  DEVICE_WIPE: "HIGH",
  DEVICE_RETIRE: "HIGH",
  DEVICE_DELETE: "HIGH",
  ENTRA_ROLE_ASSIGN: "HIGH",
  ENTRA_ROLE_REMOVE: "HIGH",
  ENTRA_REVOKE_SESSIONS: "HIGH",
  NETWORK_RESOURCE_STATUS_CHANGE: "HIGH",
  INFRA_SERVICE_STOP: "HIGH",
  LICENSE_REMOVE: "HIGH",
  ASSET_TRANSFER: "HIGH",
  ASSET_RETIRE: "HIGH",
  MOVE_OU: "HIGH",
  DEVICE_PRINTER_REMOVE: "HIGH",
  // What a confirmation asks about before the audit knows it stopped rather than started.
  DEVICE_SERVICE_STOP: "HIGH",
  // Medium: changes state, but routine when it's the right machine.
  DEVICE_RESTART: "MEDIUM",
  DEVICE_SERVICE_CHANGE: "MEDIUM",
  DEVICE_SERVICE_STARTTYPE: "MEDIUM",
  DEVICE_APP_DEPLOY: "MEDIUM",
  DEVICE_APP_UNINSTALL: "MEDIUM",
  DEVICE_DRIVER_CHANGE: "MEDIUM",
  DEVICE_SETTING_CHANGE: "MEDIUM",
  REGISTRY_SET: "MEDIUM",
  REGISTRY_DELETE: "MEDIUM",
  LICENSE_ASSIGN: "MEDIUM",
  ENTRA_APP_UNASSIGN: "MEDIUM",
  PRINTER_STATUS_CHANGE: "MEDIUM",
  PRINTER_CLEAR_QUEUE: "MEDIUM",
  SET_PASSWORD_NEVER_EXPIRES: "MEDIUM",
  ENABLE_AD_ACCOUNT: "MEDIUM",
  UNLOCK_AD_ACCOUNT: "MEDIUM",
  INFRA_SERVICE_START: "MEDIUM",
  INFRA_MAINTENANCE: "MEDIUM",
};

export const riskOf = (action: string): RiskLevel => ACTION_RISK[action] ?? "LOW";

/** How much one uncorrected mistake takes off the session score, by severity and difficulty. */
export const MISTAKE_POINTS: Record<"EASY" | "MEDIUM" | "HARD", Record<"MINOR" | "RECOVERABLE" | "SERIOUS", number>> = {
  EASY: { MINOR: 0.5, RECOVERABLE: 1, SERIOUS: 2 },
  MEDIUM: { MINOR: 1, RECOVERABLE: 2, SERIOUS: 4 },
  HARD: { MINOR: 1, RECOVERABLE: 3, SERIOUS: 6 },
};
/** Correcting a mistake yourself earns back most of the cost. */
export const CORRECTED_FACTOR = 0.35;
export const MAX_MISTAKE_PENALTY = 25;
