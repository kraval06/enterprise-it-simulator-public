import { prisma } from "@/lib/prisma";
import { isSupportedCheck, splitCheck, validateResolution } from "@/server/services/resolutionValidator";
import { scenarioForCheck } from "@/server/scenarios/definitions";
import { ensureSystemOperator } from "@/server/services/systemOperator";

/**
 * Audits every unresolved ticket against the scenario rules and repairs what it can:
 *
 *  • Supported check, no scenario metadata (tickets from before the scenario registry)
 *    → migrated: scenarioId, scenarioDataJson (the ids the check references) and
 *      difficulty are filled in from the matching scenario definition.
 *  • No check (and not created by a technician through New Ticket), an unsupported
 *    check, or a check that references resources that no longer exist
 *    → archived as invalid, with the reason recorded. Never deleted, and resolution
 *      fields are never touched, so history isn't falsified.
 *
 * Technician-created tickets (New Ticket form) legitimately have no automated check and
 * are left alone. Idempotent — runs at every server start and is safe to repeat.
 */

const SYSTEM_CREATORS = new Set(["System", "System Monitoring"]);
const ID_KEYS: Record<string, string[]> = {
  account_unlocked: ["employeeId"],
  password_reset: ["employeeId"],
  entra_signin_allowed: ["employeeId"],
  device_online: ["deviceId"],
  dns_correct: ["deviceId"],
  service_running: ["deviceId", "serviceName"],
  device_compliant: ["deviceId"],
  asset_assigned: ["employeeId"],
  printer_online: ["printerId"],
  domain_joined: ["deviceId"],
  local_user_enabled: ["deviceId", "username"],
  firewall_rule_disabled: ["deviceId", "ruleName"],
  software_installed: ["deviceId", "appId"],
  share_access: ["employeeId", "shareId", "level"],
  bitlocker_key_rotated: ["deviceId", "keySuffix"],
  updates_installed: ["deviceId"],
  account_not_expired: ["employeeId"],
  sessions_revoked: ["employeeId", "since"],
  entra_device_enabled: ["deviceId"],
  onboarded: ["firstName", "lastName", "departmentId", "licenseId"],
  system_files_healthy: ["deviceId"],
  driver_ok: ["driverId"],
  usb_storage_enabled: ["deviceId"],
  service_not_disabled: ["deviceId", "serviceName"],
  password_not_expired: ["employeeId"],
  employee_in_ou: ["employeeId", "ouId"],
  group_member: ["employeeId", "groupId"],
  not_group_member: ["employeeId", "groupId"],
  mfa_registered: ["employeeId"],
  entra_synced: ["employeeId"],
  license_assigned: ["employeeId", "licenseId"],
  app_access: ["employeeId", "enterpriseAppId"],
  entra_role: ["employeeId", "roleName"],
  password_policy_enforced: ["employeeId"],
  mailbox_has_space: ["employeeId"],
  mailbox_no_forwarding: ["employeeId"],
  mailbox_delegate: ["employeeId", "delegate"],
  issue_cleared: ["deviceId", "issue"],
  display_resolution: ["deviceId", "resolution"],
  night_light_off: ["deviceId"],
  bluetooth_on: ["deviceId"],
  updates_not_paused: ["deviceId"],
  intune_enrolled: ["deviceId"],
  checked_in_since: ["deviceId", "since"],
  encryption_enabled: ["deviceId"],
  primary_user: ["deviceId", "employeeId"],
  ip_dhcp: ["deviceId"],
  cable_connected: ["deviceId"],
  proxy_disabled: ["deviceId"],
  gpo_linked: ["gpoId", "ouId"],
  gpo_not_linked: ["gpoId", "ouId"],
  print_queue_clear: ["printerId"],
  printer_consumables_ok: ["printerId"],
  default_printer: ["deviceId", "printerId"],
  printer_connected: ["deviceId", "printerId"],
  remote_desktop_enabled: ["deviceId"],
  local_admin: ["deviceId", "username"],
  not_local_admin: ["deviceId", "username"],
  component_ok: ["deviceId", "componentKind"],
  repair_verified: ["deviceId", "componentKind", "since"],
  infra_service_running: ["resourceId", "serviceName"],
  infra_cert_valid: ["resourceId", "certificate"],
  network_resource_online: ["resourceId"],
  software_removed: ["deviceId", "appName"],
  asset_holder: ["assetId", "employeeId"],
  ticket_not_escalated: ["ticketId"],
  share_reachable: ["deviceId", "shareId"],
  share_writable: ["shareId"],
  folder_access: ["employeeId", "itemId", "level"],
  drive_mapped: ["employeeId", "letter", "shareId"],
  dns_record_correct: ["resourceId"],
  access_request_fulfilled: ["requestId"],
};

export interface IntegrityReport {
  checked: number;
  migrated: string[];
  archived: { number: string; reason: string }[];
}

export function scenarioDataFromCheck(check: string, requestingEmployeeId: string): Record<string, string> {
  const data: Record<string, string> = { employeeId: requestingEmployeeId };
  for (const { kind, args } of splitCheck(check)) {
    (ID_KEYS[kind] ?? []).forEach((key, i) => {
      if (args[i] !== undefined) data[key] = key === "ruleName" ? args.slice(i).join(":") : args[i];
    });
  }
  return data;
}

export async function auditTicketIntegrity(): Promise<IntegrityReport> {
  const report: IntegrityReport = { checked: 0, migrated: [], archived: [] };
  const tickets = await prisma.ticket.findMany({
    where: { archived: false, status: { not: "CLOSED" } },
    include: { activity: { where: { action: "CREATED" }, take: 1, orderBy: { timestamp: "asc" } } },
  });
  if (!tickets.length) return report;
  const system = await ensureSystemOperator();

  for (const t of tickets) {
    report.checked++;
    let reason: string | null = null;
    if (!t.resolutionCheck) {
      const creator = t.activity[0]?.actor;
      const technicianCreated = t.source === "MANUAL" && creator !== undefined && !SYSTEM_CREATORS.has(creator);
      if (technicianCreated) continue;
      reason = `No implementable resolution check (${t.category}${t.subcategory ? ` / ${t.subcategory}` : ""}) — the simulator can't verify a fix for it.`;
    } else if (!isSupportedCheck(t.resolutionCheck)) {
      reason = `Unsupported resolution check "${t.resolutionCheck.split(":")[0]}".`;
    } else {
      const check = await validateResolution(t.resolutionCheck);
      const missing = check.conditions.find((c) => !c.ok && /no longer exists|not found/i.test(c.reason));
      if (missing) reason = `Its affected resource is gone: ${missing.reason}`;
    }

    if (reason) {
      await prisma.$transaction(async (tx) => {
        const { count } = await tx.ticket.updateMany({
          where: { id: t.id, archived: false },
          data: { archived: true, archivedAt: new Date(), archiveReason: `Archived as invalid: ${reason}`, autoCloseAt: null },
        });
        if (!count) return;
        await tx.ticketActivity.create({ data: { ticketId: t.id, actor: "Ticket Integrity Audit", action: "ARCHIVED_INVALID", details: reason! } });
        await tx.auditEvent.create({ data: { actorId: system.id, actorName: system.displayName, action: "TICKET_ARCHIVED_INVALID", targetType: "Ticket", targetId: t.id, details: `${t.number}: ${reason}` } });
      });
      report.archived.push({ number: t.number, reason });
      continue;
    }

    if (!t.scenarioId && t.resolutionCheck) {
      const scenario = scenarioForCheck(t.resolutionCheck, t.subcategory);
      if (!scenario) continue;
      await prisma.$transaction(async (tx) => {
        await tx.ticket.update({
          where: { id: t.id },
          data: { scenarioId: scenario.id, scenarioDataJson: JSON.stringify(scenarioDataFromCheck(t.resolutionCheck!, t.requestingEmployeeId)), difficulty: scenario.tier },
        });
        await tx.ticketActivity.create({ data: { ticketId: t.id, actor: "Ticket Integrity Audit", action: "SCENARIO_MIGRATED", details: `Linked to scenario "${scenario.title}"` } });
      });
      report.migrated.push(t.number);
    }
  }
  return report;
}
