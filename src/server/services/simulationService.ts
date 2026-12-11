import { catalogDevice } from "@/lib/driverCatalog";
import { cancelRepliesForSession } from "@/server/services/employeeConversationService";
import { USBSTOR_PATH } from "@/server/services/registryService";
import { prisma } from "@/lib/prisma";
import { ensureLicenseCapacity, syncAssignedSeats } from "@/server/services/licenseInventory";
import { logAudit } from "@/lib/audit";
import { tryAcquireSimulationLock, releaseSimulationLock } from "@/lib/simulationLock";
import { randomSeed } from "@/lib/rng";
import { DIFFICULTIES, ACTIONABLE_STATUSES, type Difficulty } from "@/lib/workload";
import { ensureSystemOperator } from "@/server/services/systemOperator";
import { generateSessionCode } from "@/server/services/idGenerator";
import { validateResolution, splitCheck, CORPORATE_DNS } from "@/server/services/resolutionValidator";
import { evaluateDeviceCompliance } from "@/server/services/deviceService";
import { generateTicketBatch, getWorkloadConfig } from "@/server/services/ticketGeneratorService";
import { runLifecycleSweep } from "@/server/services/ticketLifecycleService";
import { computeSessionStats, type SessionStats } from "@/server/services/sessionStatsService";
import { DENY_GROUP } from "@/server/scenarios/referenceData";
import { REGISTRY_PROXY_PATH } from "@/lib/deviceIssues";
import { resetFaultedComponents } from "@/server/services/hardwareService";
import { ensureInfrastructure, resetInfrastructure } from "@/server/services/infrastructureService";
import { refreshGpoDriveSnapshots, repairShareCondition } from "@/server/services/shareRepairService";
import { closeLeftoverIncidents } from "@/server/services/majorIncidentService";
import { employeeIdForOperator, excludedRequesterIds } from "@/server/services/requesterPolicy";
import type { Operator, Prisma, SimulationSession } from "@prisma/client";

export { CORPORATE_DNS };

/**
 * The simulation session lifecycle: CREATED → ACTIVE ⇄ PAUSED → ENDED.
 *
 * Only one session can be ACTIVE or PAUSED at a time (the simulated organization is
 * shared, so two concurrent sessions would fight over the same accounts and devices);
 * starting a session while one is running ends the running one first, recording its
 * results.
 *
 *  • start   — repairs the environment to its baseline, ARCHIVES (never deletes) every
 *              ticket still unresolved from earlier sessions, opens the new session with
 *              its difficulty and deterministic seed, then generates the initial workload
 *              through the scenario engine. Org data (employees, devices, KB, groups,
 *              config) is preserved; only simulation faults are reset.
 *  • pause   — stops arrivals; the persisted arrival time is shifted by the pause length
 *              on resume, so a pause never causes a burst of tickets.
 *  • end     — stops arrivals, records endedAt, computes final statistics and freezes
 *              them into summaryJson. Ticket history is kept, and the session's tickets
 *              stop changing (the lifecycle sweep skips ENDED sessions).
 *  • restart — end + start with the same (or a new) difficulty. Admin only.
 */

export const DEFAULT_RESTART_TICKET_COUNT = 10;
export const MIN_RESTART_TICKET_COUNT = 3;
export const MAX_RESTART_TICKET_COUNT = 25;

/** The ACTIVE or PAUSED session, or null when no simulation is running. */
export async function getActiveSimulationSession(): Promise<SimulationSession | null> {
  return prisma.simulationSession.findFirst({ where: { status: { in: ["ACTIVE", "PAUSED"] } }, orderBy: { startedAt: "desc" } });
}

export async function getSimulationStatus() {
  const session = await getActiveSimulationSession();
  const config = await getWorkloadConfig();
  const where = session ? { sessionId: session.id } : { id: "__none__" };
  const [total, actionable, resolved] = await Promise.all([
    prisma.ticket.count({ where }),
    prisma.ticket.count({ where: { ...where, archived: false, status: { in: [...ACTIONABLE_STATUSES] } } }),
    prisma.ticket.count({ where: { ...where, status: { in: ["RESOLVED", "CLOSED"] } } }),
  ]);
  return {
    session,
    workload: session ? config[session.difficulty] : null,
    config,
    stats: { total, actionable, resolved },
  };
}

export interface RepairSummary {
  remoteDesktopRestored: number;
  accountsUnlocked: number;
  accountsReenabled: number;
  signInUnblocked: number;
  devicesReconnected: number;
  dnsCorrected: number;
  domainRejoined: number;
  intuneReenrolled: number;
  encryptionRestored: number;
  servicesRestarted: number;
  localAccountsReenabled: number;
  firewallRulesDisabled: number;
  printersRestored: number;
  assetsReturnedToService: number;
  denyMembershipsRemoved: number;
}

export interface StartSummary {
  session: { id: string; code: string; startedAt: Date; difficulty: Difficulty; seed: number };
  previousSessionCode: string | null;
  archived: { tickets: number };
  repaired: RepairSummary;
  compliance: { compliant: number; noncompliant: number };
  generated: { count: number; numbers: string[] };
}

/** Starts a new session (ending any running one first). */
export async function startSession(actor: Operator, options: { difficulty: Difficulty; seed?: number; initialTickets?: number }): Promise<StartSummary> {
  if (!DIFFICULTIES.includes(options.difficulty)) throw new Error("Choose Easy, Medium, or Hard.");
  if (options.initialTickets !== undefined && (!Number.isInteger(options.initialTickets) || options.initialTickets < 0 || options.initialTickets > MAX_RESTART_TICKET_COUNT)) {
    throw new Error(`Initial tickets must be between 0 and ${MAX_RESTART_TICKET_COUNT}.`);
  }
  if (!tryAcquireSimulationLock()) throw new Error("A simulation is already being started or ended — try again in a moment.");
  try {
    const running = await getActiveSimulationSession();
    if (running) await finalizeSession(running.id, actor, "superseded by a new session");
    return await openSession(actor, options, running?.code ?? null);
  } finally {
    releaseSimulationLock();
  }
}

type FailedCheck = { kind: string; args: string[]; affectedAssetId: string | null };

/** Puts right one fault that has no org-wide baseline, for a ticket being removed from play. */
export async function repairFailedCondition(tx: Prisma.TransactionClient, check: FailedCheck, actor: Operator, repaired: RepairSummary, now: Date) {
  const [a0, a1] = check.args;
  switch (check.kind) {
    case "firewall_rule_disabled": {
      const [deviceId, ...name] = check.args;
      repaired.firewallRulesDisabled += (await tx.firewallRule.updateMany({ where: { deviceId, name: name.join(":"), enabled: true }, data: { enabled: false } })).count;
      return;
    }
    case "driver_ok": {
      const driver = await tx.deviceDriver.findUnique({ where: { id: a0 } });
      if (!driver) return;
      const cat = catalogDevice(driver.instanceId);
      await tx.deviceDriver.update({ where: { id: driver.id }, data: cat ? { version: cat.baseline, previousVersion: cat.baselinePrevious, enabled: true, installed: true, problemCode: 0, pendingVersion: null, hardwareFailed: false } : { enabled: true, installed: true, problemCode: 0, pendingVersion: null, hardwareFailed: false } });
      return;
    }
    case "usb_storage_enabled":
      await tx.registryValue.deleteMany({ where: { deviceId: a0, path: USBSTOR_PATH, name: "Start" } });
      return;
    case "entra_device_enabled":
      await tx.device.updateMany({ where: { id: a0 }, data: { entraDeviceEnabled: true } });
      return;
    case "account_not_expired":
      repaired.accountsReenabled += (await tx.employee.updateMany({ where: { id: a0, adAccountExpires: { lte: now } }, data: { adAccountExpires: null } })).count;
      return;
    case "entra_signin_allowed":
      repaired.signInUnblocked += (await tx.employee.updateMany({ where: { id: a0, entraSignInBlocked: true }, data: { entraSignInBlocked: false } })).count;
      return;
    case "share_access":
      repaired.denyMembershipsRemoved += (await tx.groupMembership.deleteMany({ where: { employeeId: a0, group: { name: DENY_GROUP } } })).count;
      await repairShareCondition(tx, check.kind, check.args);
      return;
    case "asset_assigned": {
      const asset =
        (check.affectedAssetId ? await tx.asset.findFirst({ where: { id: check.affectedAssetId, status: "IN_REPAIR" } }) : null) ??
        (await tx.asset.findFirst({ where: { assignedEmployeeId: a0, status: "IN_REPAIR", category: { in: ["LAPTOP", "DESKTOP"] } } }));
      if (!asset) return;
      await tx.asset.update({ where: { id: asset.id }, data: { status: "IN_USE", assignedEmployeeId: a0, notes: null } });
      await tx.assetMaintenanceEvent.create({ data: { assetId: asset.id, eventType: "Repair", notes: "Returned to service at the start of a new simulation session.", performedBy: actor.displayName } });
      repaired.assetsReturnedToService += 1;
      return;
    }
    case "password_not_expired":
      await tx.employee.updateMany({ where: { id: a0 }, data: { adPasswordLastSet: now } });
      return;
    case "employee_in_ou":
      await tx.employee.updateMany({ where: { id: a0 }, data: { organizationalUnitId: a1 } });
      return;
    case "group_member":
      if (await tx.securityGroup.findUnique({ where: { id: a1 } })) await tx.groupMembership.upsert({ where: { employeeId_groupId: { employeeId: a0, groupId: a1 } }, create: { employeeId: a0, groupId: a1 }, update: {} });
      return;
    case "not_group_member":
      await tx.groupMembership.deleteMany({ where: { employeeId: a0, groupId: a1 } });
      return;
    case "mfa_registered":
      await tx.employee.updateMany({ where: { id: a0 }, data: { entraMfaRegistered: true } });
      return;
    case "entra_synced":
      await tx.employee.updateMany({ where: { id: a0 }, data: { entraSynced: true, entraEnabled: true, entraLastSync: now } });
      return;
    case "license_assigned":
      if (await tx.license.findUnique({ where: { id: a1 } })) {
        await tx.licenseAssignment.upsert({ where: { employeeId_licenseId: { employeeId: a0, licenseId: a1 } }, create: { employeeId: a0, licenseId: a1 }, update: {} });
        await ensureLicenseCapacity(tx);
        await syncAssignedSeats(a1, tx);
      }
      return;
    case "password_policy_enforced":
      await tx.employee.updateMany({ where: { id: a0 }, data: { adPasswordNeverExpires: false } });
      return;
    case "mailbox_has_space":
      await tx.employeeMailbox.updateMany({ where: { employeeId: a0 }, data: { usedGB: 20 } });
      return;
    case "mailbox_no_forwarding":
      await tx.employeeMailbox.updateMany({ where: { employeeId: a0 }, data: { forwardingAddress: null } });
      return;
    case "display_resolution":
      await tx.device.updateMany({ where: { id: a0 }, data: { displayResolution: a1.replaceAll("_", " ") } });
      return;
    case "bluetooth_on":
      await tx.device.updateMany({ where: { id: a0 }, data: { bluetoothEnabled: true } });
      return;
    case "checked_in_since":
      await tx.device.updateMany({ where: { id: a0 }, data: { lastCheckIn: now } });
      return;
    case "primary_user":
      await tx.device.updateMany({ where: { id: a0 }, data: { assignedEmployeeId: a1 } });
      return;
    case "ip_dhcp": {
      const d = await tx.device.findUnique({ where: { id: a0 }, select: { hostname: true } });
      if (d) await tx.device.update({ where: { id: a0 }, data: { staticIp: false, ipAddress: `10.20.${(d.hostname.length * 7) % 200}.${(d.hostname.charCodeAt(d.hostname.length - 1) % 200) + 20}` } });
      return;
    }
    case "proxy_disabled":
      await tx.registryValue.deleteMany({ where: { deviceId: a0, path: REGISTRY_PROXY_PATH, name: "ProxyEnable" } });
      return;
    case "gpo_linked":
      await tx.gPOLink.upsert({ where: { gpoId_ouId: { gpoId: a0, ouId: a1 } }, create: { gpoId: a0, ouId: a1 }, update: {} });
      return;
    case "gpo_not_linked":
      await tx.gPOLink.deleteMany({ where: { gpoId: a0, ouId: a1 } });
      return;
    case "default_printer":
      await tx.devicePrinter.updateMany({ where: { deviceId: a0 }, data: { isDefault: false } });
      await tx.devicePrinter.updateMany({ where: { deviceId: a0, printerId: a1 }, data: { isDefault: true } });
      return;
    case "printer_connected":
      await tx.devicePrinter.upsert({ where: { deviceId_printerId: { deviceId: a0, printerId: a1 } }, create: { deviceId: a0, printerId: a1, isDefault: false }, update: {} });
      return;
    case "not_local_admin":
      await tx.localUser.updateMany({ where: { deviceId: a0, username: a1 }, data: { isLocalAdmin: false } });
      return;
    case "asset_holder":
      await tx.asset.updateMany({ where: { id: a0 }, data: { assignedEmployeeId: a1 } });
      return;
    default:
      // Shared drive faults (ACLs, nesting, drive maps, folders, adapters).
      if (await repairShareCondition(tx, check.kind, check.args)) return;
      // Requests that were simply never granted (roles, delegates, app access), and faults
      // the org-wide baseline clears: nothing left behind to repair.
      return;
  }
}

/**
 * Removes any active ticket whose requester is the technician (or IT staff, under that
 * setting) from the queue and repairs its fault. Closed tickets and history are untouched.
 */
export async function auditRequesterConflicts(now = new Date()) {
  const active = await prisma.ticket.findMany({ where: { archived: false, status: { notIn: ["CLOSED", "RESOLVED"] }, scenarioId: { not: null } }, select: { id: true, number: true, requestingEmployeeId: true, resolutionCheck: true, affectedAssetId: true, sessionId: true } });
  let removed = 0;
  for (const t of active) {
    if (!(await excludedRequesterIds(t.sessionId, prisma, now)).has(t.requestingEmployeeId)) continue;
    const system = await ensureSystemOperator();
    await prisma.$transaction(async (tx) => {
      const repaired = emptyRepairs();
      for (const c of t.resolutionCheck ? splitCheck(t.resolutionCheck) : []) {
        if (!(await validateResolution(`${c.kind}:${c.args.join(":")}`, tx)).ok) await repairDirectFault(tx, { ...c, affectedAssetId: t.affectedAssetId }, system, repaired, now);
      }
      await tx.ticket.update({ where: { id: t.id }, data: { archived: true, archivedAt: now, archiveReason: "Requester is the technician working this session, so it was removed from the queue. The underlying fault was repaired." } });
      await tx.ticketActivity.create({ data: { ticketId: t.id, actor: "System", action: "ARCHIVED", details: "Removed from the active queue: the requester is a technician." } });
    });
    removed++;
  }
  return removed;
}

function emptyRepairs(): RepairSummary {
  return { remoteDesktopRestored: 0, accountsUnlocked: 0, accountsReenabled: 0, signInUnblocked: 0, devicesReconnected: 0, dnsCorrected: 0, domainRejoined: 0, intuneReenrolled: 0, encryptionRestored: 0, servicesRestarted: 0, localAccountsReenabled: 0, firewallRulesDisabled: 0, printersRestored: 0, assetsReturnedToService: 0, denyMembershipsRemoved: 0 };
}

/** Faults usually cleared by the session's org-wide baseline, applied to one ticket's resources. */
async function repairDirectFault(tx: Prisma.TransactionClient, check: FailedCheck, actor: Operator, repaired: RepairSummary, now: Date) {
  const [a0, a1] = check.args;
  switch (check.kind) {
    case "account_unlocked":
      await tx.employee.updateMany({ where: { id: a0 }, data: { adLockedOut: false, adBadPasswordCount: 0, adEnabled: true, entraEnabled: true } });
      return;
    case "password_reset":
      await tx.employee.updateMany({ where: { id: a0 }, data: { adPasswordLastSet: now } });
      return;
    case "device_online":
      await tx.device.updateMany({ where: { id: a0 }, data: { ethernetEnabled: true, wifiEnabled: true, ethernetCableConnected: true, onlineStatus: "ONLINE" } });
      return;
    case "dns_correct":
      await tx.device.updateMany({ where: { id: a0 }, data: { dnsServers: CORPORATE_DNS } });
      return;
    case "service_running":
      await tx.deviceService.updateMany({ where: { deviceId: a0, serviceName: a1 }, data: { status: "Running" } });
      return;
    case "service_not_disabled":
      await tx.deviceService.updateMany({ where: { deviceId: a0, serviceName: a1 }, data: { startType: "Automatic" } });
      return;
    case "printer_online":
      await tx.printer.updateMany({ where: { id: a0 }, data: { status: "Online", spoolerRunning: true, queuedJobs: 0 } });
      return;
    case "print_queue_clear":
      await tx.printer.updateMany({ where: { id: a0 }, data: { queuedJobs: 0 } });
      return;
    case "printer_consumables_ok":
      await tx.printer.updateMany({ where: { id: a0 }, data: { consumablesStatus: "OK" } });
      return;
    case "issue_cleared":
      await tx.deviceIssue.updateMany({ where: { deviceId: a0, kind: a1, clearedAt: null }, data: { clearedAt: now, clearedBy: "Requester audit" } });
      return;
    case "cable_connected":
      await tx.device.updateMany({ where: { id: a0 }, data: { ethernetCableConnected: true, onlineStatus: "ONLINE" } });
      return;
    case "night_light_off":
      await tx.device.updateMany({ where: { id: a0 }, data: { nightLightEnabled: false } });
      return;
    case "updates_not_paused":
      await tx.device.updateMany({ where: { id: a0 }, data: { updatesPausedUntil: null } });
      return;
    case "intune_enrolled":
      await tx.device.updateMany({ where: { id: a0 }, data: { intuneEnrolled: true } });
      return;
    case "encryption_enabled":
      await tx.device.updateMany({ where: { id: a0 }, data: { encryptionEnabled: true } });
      return;
    case "remote_desktop_enabled":
      await tx.device.updateMany({ where: { id: a0 }, data: { remoteDesktopEnabled: true } });
      return;
    case "component_ok":
      await resetFaultedComponents(tx, a0);
      await tx.deviceDriver.updateMany({ where: { deviceId: a0 }, data: { hardwareFailed: false } });
      return;
    default:
      await repairFailedCondition(tx, check, actor, repaired, now);
  }
}

async function openSession(actor: Operator, options: { difficulty: Difficulty; seed?: number; initialTickets?: number }, previousCode: string | null): Promise<StartSummary> {
  await ensureInfrastructure();
  // ── 1. Read phase: which per-ticket repairs are needed ─────────────────────────
  const stale = await prisma.ticket.findMany({
    where: { archived: false, status: { not: "CLOSED" } },
    select: { id: true, resolutionCheck: true, affectedAssetId: true },
  });
  const failing: { kind: string; args: string[]; affectedAssetId: string | null }[] = [];
  for (const t of stale) {
    if (!t.resolutionCheck) continue;
    for (const c of splitCheck(t.resolutionCheck)) {
      if (!(await validateResolution(`${c.kind}:${c.args.join(":")}`)).ok) failing.push({ ...c, affectedAssetId: t.affectedAssetId });
    }
  }

  // ── 2. One transaction: archive leftovers, repair the environment, open session ──
  const now = new Date();
  const seed = options.seed ?? randomSeed();
  const { session, archived, repaired } = await prisma.$transaction(
    async (tx) => {
      const archived = {
        tickets: (
          await tx.ticket.updateMany({
            where: { archived: false, status: { not: "CLOSED" } },
            data: { archived: true, archivedAt: now, archiveReason: `Unresolved when a new session started (${previousCode ? `previous session ${previousCode}` : "pre-session ticket"}); its underlying fault was reset.`, autoCloseAt: null },
          })
        ).count,
      };
      const live = { retired: false };
      const repaired: RepairSummary = {
        accountsUnlocked: (await tx.employee.updateMany({ where: { adLockedOut: true }, data: { adLockedOut: false, adBadPasswordCount: 0 } })).count,
        accountsReenabled: (
          await tx.employee.updateMany({
            where: { employmentStatus: "ACTIVE", OR: [{ adEnabled: false }, { entraEnabled: false }] },
            data: { adEnabled: true, entraEnabled: true, entraSynced: true, entraLastSync: now },
          })
        ).count,
        signInUnblocked: 0,
        devicesReconnected: (
          await tx.device.updateMany({
            where: { ...live, OR: [{ ethernetEnabled: false }, { wifiEnabled: false }, { onlineStatus: { not: "ONLINE" } }] },
            data: { ethernetEnabled: true, wifiEnabled: true, onlineStatus: "ONLINE" },
          })
        ).count,
        remoteDesktopRestored: (await tx.device.updateMany({ where: { ...live, remoteDesktopEnabled: false }, data: { remoteDesktopEnabled: true } })).count,
        dnsCorrected: (await tx.device.updateMany({ where: { ...live, dnsServers: { not: CORPORATE_DNS } }, data: { dnsServers: CORPORATE_DNS } })).count,
        domainRejoined: (await tx.device.updateMany({ where: { ...live, domainJoined: false }, data: { domainJoined: true } })).count,
        intuneReenrolled: (await tx.device.updateMany({ where: { ...live, intuneEnrolled: false }, data: { intuneEnrolled: true } })).count,
        encryptionRestored: (await tx.device.updateMany({ where: { ...live, encryptionEnabled: false }, data: { encryptionEnabled: true } })).count,
        servicesRestarted: (await tx.deviceService.updateMany({ where: { status: { not: "Running" }, device: live }, data: { status: "Running" } })).count,
        localAccountsReenabled: (await tx.localUser.updateMany({ where: { username: "localadmin", enabled: false }, data: { enabled: true } })).count,
        firewallRulesDisabled: 0,
        printersRestored: (
          await tx.printer.updateMany({ where: { OR: [{ status: { not: "Online" } }, { spoolerRunning: false }] }, data: { status: "Online", spoolerRunning: true, queuedJobs: 0 } })
        ).count,
        assetsReturnedToService: 0,
        denyMembershipsRemoved: 0,
      };
      await tx.printer.updateMany({ where: { consumablesStatus: "Needs Maintenance" }, data: { consumablesStatus: "OK" } });
      // Image baseline: every default service starts automatically; system files intact.
      await tx.deviceService.updateMany({ where: { startType: "Disabled", device: live }, data: { startType: "Automatic" } });
      await tx.device.updateMany({ where: { ...live, OR: [{ systemFilesCorrupt: true }, { componentStoreCorrupt: true }] }, data: { systemFilesCorrupt: false, componentStoreCorrupt: false } });

      // Faults with no org-wide baseline invariant are repaired per failing check.
      for (const check of failing) await repairDirectFault(tx, check, actor, repaired, now);
      await tx.device.updateMany({ where: { ...live, ethernetCableConnected: false }, data: { ethernetCableConnected: true } });
      await tx.deviceIssue.updateMany({ where: { clearedAt: null }, data: { clearedAt: now, clearedBy: "New session" } });
      await tx.printer.updateMany({ where: { consumablesStatus: { not: "OK" } }, data: { consumablesStatus: "OK" } });
      await tx.deviceDriver.updateMany({ where: { hardwareFailed: true }, data: { hardwareFailed: false } });
      await tx.deviceDriver.updateMany({ where: { pendingVersion: { not: null } }, data: { pendingVersion: null } });
      await resetFaultedComponents(tx);
      await tx.repairWorkOrder.updateMany({ where: { status: { notIn: ["COMPLETED", "CANCELLED"] } }, data: { status: "CANCELLED" } });
      await tx.partReservation.updateMany({ where: { status: "RESERVED" }, data: { status: "RELEASED" } });
      await tx.sparePart.updateMany({ where: { reserved: { gt: 0 } }, data: { reserved: 0 } });
      await resetInfrastructure(tx);
      await closeLeftoverIncidents(tx, now);
      // Last: drive maps applied while a now-repaired fault was in place are brought up to date.
      await refreshGpoDriveSnapshots(tx, now);

      await tx.ticketGeneratorState.updateMany({ data: { totalGenerated: 0, lastGeneratedAt: null } });
      const session = await tx.simulationSession.create({
        data: { code: generateSessionCode(now), status: "ACTIVE", difficulty: options.difficulty, seed, startedAt: now, startedById: actor.id, startedByName: actor.displayName, technicianEmployeeId: await employeeIdForOperator(actor, tx), actionsAssessedAt: now },
      });
      return { session, archived, repaired };
    },
    { timeout: 60_000 }
  );

  // ── 3. Post-commit: derived compliance, then the initial workload ──────────────
  const compliance = { compliant: 0, noncompliant: 0 };
  for (const { id } of await prisma.device.findMany({ where: { retired: false, intuneEnrolled: true }, select: { id: true } })) {
    const { compliant } = await evaluateDeviceCompliance(id);
    await prisma.device.update({ where: { id }, data: { complianceStatus: compliant ? "COMPLIANT" : "NONCOMPLIANT" } });
    if (compliant) compliance.compliant++;
    else compliance.noncompliant++;
  }

  const config = await getWorkloadConfig();
  const initial = options.initialTickets ?? config[options.difficulty].initialTickets;
  const system = await ensureSystemOperator();
  const tickets = initial > 0 ? await generateTicketBatch(initial, system) : [];

  // Training scenarios point at a ticket of the kind they practice; re-link them to an
  // equivalent ticket from the new batch where one exists.
  for (const s of await prisma.trainingScenario.findMany({ where: { relatedTicketId: { not: null } }, select: { id: true, relatedTicketId: true } })) {
    const old = await prisma.ticket.findUnique({ where: { id: s.relatedTicketId! }, select: { resolutionCheck: true } });
    const kind = old?.resolutionCheck?.split(":")[0];
    const match = kind ? tickets.find((t) => t.resolutionCheck?.startsWith(`${kind}:`)) : undefined;
    // With no equivalent in this batch, clear it rather than point at an archived ticket.
    await prisma.trainingScenario.update({ where: { id: s.id }, data: { relatedTicketId: match?.id ?? null } });
  }

  const repairedTotal = Object.values(repaired).reduce((a, b) => a + b, 0);
  await logAudit({
    actor,
    action: "SIMULATION_START",
    targetType: "SimulationSession",
    targetId: session.id,
    details: `Started ${session.code} (${options.difficulty}, seed ${seed}): archived ${archived.tickets} unresolved ticket(s), repaired ${repairedTotal} fault(s), generated ${tickets.length} ticket(s)`,
  });

  return {
    session: { id: session.id, code: session.code, startedAt: session.startedAt, difficulty: options.difficulty, seed },
    previousSessionCode: previousCode,
    archived,
    repaired,
    compliance,
    generated: { count: tickets.length, numbers: tickets.map((t) => t.number) },
  };
}

/** Ends the session: stops arrivals, records endedAt, freezes the statistics. */
async function finalizeSession(sessionId: string, actor: Operator, reason?: string): Promise<SessionStats> {
  // Settle any transition that's already due (e.g. a fix made just before ending) so the
  // frozen results reflect the environment at the moment the session ended.
  await runLifecycleSweep();
  const now = new Date();
  const session = await prisma.simulationSession.findUniqueOrThrow({ where: { id: sessionId } });
  if (session.status === "ENDED") throw new Error(`Session ${session.code} has already ended.`);
  const pausedMs = session.pausedMs + (session.pausedAt ? now.getTime() - session.pausedAt.getTime() : 0);
  const { count } = await prisma.simulationSession.updateMany({
    where: { id: sessionId, status: { not: "ENDED" } },
    data: { status: "ENDED", endedAt: now, nextArrivalAt: null, pausedAt: null, pausedMs },
  });
  if (count === 0) throw new Error(`Session ${session.code} has already ended.`);
  // No employee replies after the session ends.
  await cancelRepliesForSession(sessionId);
  const stats = await computeSessionStats(sessionId, now);
  await prisma.simulationSession.update({ where: { id: sessionId }, data: { summaryJson: JSON.stringify(stats), ticketCount: stats.productivity.received } });
  await logAudit({
    actor,
    action: "SIMULATION_END",
    targetType: "SimulationSession",
    targetId: sessionId,
    details: `Ended ${session.code}${reason ? ` (${reason})` : ""}: ${stats.productivity.resolved}/${stats.productivity.received} resolved, score ${stats.performance.score ?? "n/a"}`,
  });
  return stats;
}

export async function endSession(actor: Operator, sessionId?: string): Promise<SessionStats> {
  if (!tryAcquireSimulationLock()) throw new Error("A simulation is already being started or ended — try again in a moment.");
  try {
    const session = sessionId ? await prisma.simulationSession.findUnique({ where: { id: sessionId } }) : await getActiveSimulationSession();
    if (!session || session.status === "ENDED") throw new Error("There is no running simulation session to end.");
    return await finalizeSession(session.id, actor);
  } finally {
    releaseSimulationLock();
  }
}

export async function pauseSession(actor: Operator) {
  const session = await getActiveSimulationSession();
  if (!session || session.status !== "ACTIVE") throw new Error("There is no active session to pause.");
  const { count } = await prisma.simulationSession.updateMany({ where: { id: session.id, status: "ACTIVE" }, data: { status: "PAUSED", pausedAt: new Date() } });
  if (!count) throw new Error("The session is no longer active.");
  await logAudit({ actor, action: "SIMULATION_PAUSE", targetType: "SimulationSession", targetId: session.id, details: `Paused ${session.code}` });
  return prisma.simulationSession.findUniqueOrThrow({ where: { id: session.id } });
}

export async function resumeSession(actor: Operator) {
  const session = await getActiveSimulationSession();
  if (!session || session.status !== "PAUSED" || !session.pausedAt) throw new Error("There is no paused session to resume.");
  const now = new Date();
  const pausedFor = now.getTime() - session.pausedAt.getTime();
  const { count } = await prisma.simulationSession.updateMany({
    where: { id: session.id, status: "PAUSED" },
    data: {
      status: "ACTIVE",
      pausedAt: null,
      pausedMs: session.pausedMs + pausedFor,
      nextArrivalAt: session.nextArrivalAt ? new Date(session.nextArrivalAt.getTime() + pausedFor) : null,
    },
  });
  if (!count) throw new Error("The session is no longer paused.");
  await logAudit({ actor, action: "SIMULATION_RESUME", targetType: "SimulationSession", targetId: session.id, details: `Resumed ${session.code} after ${Math.round(pausedFor / 1000)}s` });
  return prisma.simulationSession.findUniqueOrThrow({ where: { id: session.id } });
}

/** Service Desk "Restart Simulation": end the running session (results are kept) and
 * start a fresh one. Administrators only. */
export async function restartSimulation(actor: Operator, options: { ticketCount?: number; difficulty?: Difficulty; seed?: number } = {}): Promise<StartSummary> {
  if (actor.role !== "ADMIN") throw new Error("Only administrators can restart the simulation.");
  const ticketCount = Math.round(options.ticketCount ?? DEFAULT_RESTART_TICKET_COUNT);
  if (!Number.isFinite(ticketCount) || ticketCount < MIN_RESTART_TICKET_COUNT || ticketCount > MAX_RESTART_TICKET_COUNT) {
    throw new Error(`Ticket count must be between ${MIN_RESTART_TICKET_COUNT} and ${MAX_RESTART_TICKET_COUNT}.`);
  }
  const running = await getActiveSimulationSession();
  const summary = await startSession(actor, { difficulty: options.difficulty ?? running?.difficulty ?? "MEDIUM", seed: options.seed, initialTickets: ticketCount });
  await logAudit({ actor, action: "SIMULATION_RESTART", targetType: "SimulationSession", targetId: summary.session.id, details: `Restarted: ${summary.previousSessionCode ?? "none"} -> ${summary.session.code}` });
  return summary;
}

export async function listSessions() {
  return prisma.simulationSession.findMany({
    orderBy: { startedAt: "desc" },
    take: 50,
    select: { id: true, code: true, status: true, difficulty: true, startedAt: true, endedAt: true, startedByName: true, ticketCount: true, summaryJson: true },
  });
}

/** Statistics for any session: frozen summary for ended sessions, live otherwise. */
export async function getSessionResults(sessionId: string): Promise<SessionStats> {
  const session = await prisma.simulationSession.findUniqueOrThrow({ where: { id: sessionId } });
  if (session.status === "ENDED" && session.summaryJson) {
    const frozen = JSON.parse(session.summaryJson) as SessionStats;
    // Comparison data can grow after a session ends; everything else stays frozen.
    const live = await computeSessionStats(sessionId, session.endedAt ?? new Date());
    return { ...frozen, previous: live.previous.filter((p) => !p.endedAt || !session.endedAt || new Date(p.endedAt) < session.endedAt) };
  }
  return computeSessionStats(sessionId);
}
