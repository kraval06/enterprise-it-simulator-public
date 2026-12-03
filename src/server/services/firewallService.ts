import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import type { Operator } from "@prisma/client";

export async function listFirewallRules(deviceId: string) {
  return prisma.firewallRule.findMany({ where: { deviceId }, orderBy: { name: "asc" } });
}

export async function findFirewallRule(deviceId: string, name: string) {
  return prisma.firewallRule.findUnique({ where: { deviceId_name: { deviceId, name } } });
}

export async function setFirewallRuleEnabled(deviceId: string, name: string, enabled: boolean, actor: Operator) {
  const rule = await findFirewallRule(deviceId, name);
  if (!rule) throw new Error(`Firewall rule '${name}' not found on this device.`);
  const updated = await prisma.firewallRule.update({ where: { id: rule.id }, data: { enabled } });
  await logAudit({
    actor,
    action: enabled ? "FIREWALL_RULE_ENABLE" : "FIREWALL_RULE_DISABLE",
    targetType: "FirewallRule",
    targetId: rule.id,
    details: `${name} on device ${deviceId} ${enabled ? "enabled" : "disabled"}`,
  });
  return updated;
}

export async function createFirewallRule(
  deviceId: string,
  input: { name: string; direction: "Inbound" | "Outbound"; action: "Allow" | "Block"; protocol: "TCP" | "UDP" | "Any"; localPort?: string },
  actor: Operator
) {
  const existing = await findFirewallRule(deviceId, input.name);
  if (existing) throw new Error(`A firewall rule named '${input.name}' already exists on this device.`);
  const rule = await prisma.firewallRule.create({
    data: {
      deviceId,
      name: input.name,
      direction: input.direction,
      action: input.action,
      protocol: input.protocol,
      localPort: input.localPort,
    },
  });
  await logAudit({
    actor,
    action: "FIREWALL_RULE_CREATE",
    targetType: "FirewallRule",
    targetId: rule.id,
    details: `${input.name} created on device ${deviceId} (${input.direction} ${input.action} ${input.protocol} ${input.localPort ?? "Any"})`,
  });
  return rule;
}
