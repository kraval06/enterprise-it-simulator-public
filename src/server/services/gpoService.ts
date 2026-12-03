import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import type { Operator } from "@prisma/client";

export async function createGpo(input: { name: string; description?: string; settings: Record<string, unknown> }, actor: Operator) {
  const gpo = await prisma.groupPolicyObject.create({
    data: { name: input.name, description: input.description, settingsJson: JSON.stringify(input.settings ?? {}) },
  });
  await logAudit({ actor, action: "CREATE_GPO", targetType: "GroupPolicyObject", targetId: gpo.id, details: gpo.name });
  return gpo;
}

export async function linkGpoToOu(gpoId: string, ouId: string, actor: Operator) {
  const [gpo, ou] = await Promise.all([
    prisma.groupPolicyObject.findUniqueOrThrow({ where: { id: gpoId } }),
    prisma.organizationalUnit.findUniqueOrThrow({ where: { id: ouId } }),
  ]);
  const existing = await prisma.gPOLink.findUnique({ where: { gpoId_ouId: { gpoId, ouId } } });
  if (existing) {
    throw new Error(`${gpo.name} is already linked to ${ou.path}.`);
  }
  const link = await prisma.gPOLink.create({ data: { gpoId, ouId } });
  await logAudit({
    actor,
    action: "LINK_GPO",
    targetType: "GroupPolicyObject",
    targetId: gpoId,
    details: `Linked "${gpo.name}" to OU "${ou.path}"`,
    relatedId: ouId,
  });
  return link;
}

export async function unlinkGpoFromOu(gpoId: string, ouId: string, actor: Operator) {
  const [gpo, ou] = await Promise.all([
    prisma.groupPolicyObject.findUniqueOrThrow({ where: { id: gpoId } }),
    prisma.organizationalUnit.findUniqueOrThrow({ where: { id: ouId } }),
  ]);
  await prisma.gPOLink.delete({ where: { gpoId_ouId: { gpoId, ouId } } });
  await logAudit({
    actor,
    action: "UNLINK_GPO",
    targetType: "GroupPolicyObject",
    targetId: gpoId,
    details: `Unlinked "${gpo.name}" from OU "${ou.path}"`,
    relatedId: ouId,
  });
}

/**
 * Simulated `gpupdate /force`: re-reads every GPO linked to the computer's OU and
 * returns a report, mirroring real `gpresult`. Settings are evaluated live wherever they
 * matter rather than copied at gpupdate time: password max age (accountPolicyService),
 * drive maps (File Explorer and `net use`, via workstationService.explorerView).
 */
export async function simulateGpUpdate(ouId: string) {
  const ou = await prisma.organizationalUnit.findUniqueOrThrow({
    where: { id: ouId },
    include: { gpoLinks: { include: { gpo: true } }, parent: { include: { gpoLinks: { include: { gpo: true } } } } },
  });
  const appliedGpos = [
    ...ou.gpoLinks.map((l) => l.gpo),
    ...(ou.parent?.gpoLinks.map((l) => l.gpo) ?? []),
  ];
  return {
    ouPath: ou.path,
    appliedGpos: appliedGpos.map((g) => ({ name: g.name, settings: JSON.parse(g.settingsJson) })),
    timestamp: new Date().toISOString(),
  };
}

export interface GpoDriveItem {
  letter: string;
  path: string;
  group?: string | null;
}

/** The Drive Maps preference items of a GPO (User Configuration > Preferences > Drive Maps). */
export async function gpoDriveMaps(gpoId: string) {
  const gpo = await prisma.groupPolicyObject.findUniqueOrThrow({ where: { id: gpoId } });
  let settings: { drives?: GpoDriveItem[] } = {};
  try {
    settings = JSON.parse(gpo.settingsJson || "{}");
  } catch {
    settings = {};
  }
  return settings.drives ?? [];
}

/**
 * Replaces a GPO's drive map items. Each item is a letter, a \\server\share path and an
 * optional security group it is targeted to (item-level targeting). Users get the change
 * at their next policy refresh (gpupdate /force or sign-in), not instantly.
 */
export async function setGpoDriveMaps(gpoId: string, items: GpoDriveItem[], actor: Operator) {
  const gpo = await prisma.groupPolicyObject.findUniqueOrThrow({ where: { id: gpoId } });
  const clean: GpoDriveItem[] = [];
  for (const raw of items) {
    const m = /^([A-Za-z]):?$/.exec((raw.letter ?? "").trim());
    if (!m || "ABCD".includes(m[1].toUpperCase())) throw new Error(`"${raw.letter}" isn't a usable drive letter (E: to Z:).`);
    const letter = `${m[1].toUpperCase()}:`;
    if (clean.some((c) => c.letter === letter)) throw new Error(`${letter} is mapped twice in this policy.`);
    const path = (raw.path ?? "").trim();
    if (!/^\\\\[^\\]+\\[^\\]+/.test(path)) throw new Error(`"${path}" isn't a \\\\server\\share path.`);
    const group = raw.group?.trim() || null;
    if (group && !(await prisma.securityGroup.findUnique({ where: { name: group } }))) throw new Error(`Item-level targeting: there's no group named ${group}.`);
    clean.push({ letter, path, group });
  }
  const before = await gpoDriveMaps(gpoId);
  let settings: Record<string, unknown> = {};
  try {
    settings = JSON.parse(gpo.settingsJson || "{}");
  } catch {
    settings = {};
  }
  await prisma.groupPolicyObject.update({ where: { id: gpoId }, data: { settingsJson: JSON.stringify({ ...settings, drives: clean }) } });
  const fmt = (d: GpoDriveItem) => `${d.letter} ${d.path}${d.group ? ` [${d.group}]` : ""}`;
  const added = clean.filter((c) => !before.some((b) => fmt({ ...b, letter: `${b.letter.replace(/:$/, "")}:` }) === fmt(c))).map(fmt);
  const removed = before.filter((b) => !clean.some((c) => fmt({ ...b, letter: `${b.letter.replace(/:$/, "")}:` }) === fmt(c))).map(fmt);
  await logAudit({ actor, action: "GPO_DRIVE_MAPS", targetType: "GroupPolicyObject", targetId: gpoId, details: `${gpo.name} drive maps: ${[...added.map((a) => `+${a}`), ...removed.map((r) => `-${r}`)].join("; ") || "no change"}` });
  return clean;
}
