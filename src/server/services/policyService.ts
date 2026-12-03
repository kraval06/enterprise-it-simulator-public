import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import type { Operator, PolicyType } from "@prisma/client";

export async function createPolicy(
  input: { name: string; type: PolicyType; description?: string; settings: Record<string, unknown>; assignedGroup?: string },
  actor: Operator
) {
  const policy = await prisma.configurationPolicy.create({
    data: {
      name: input.name,
      type: input.type,
      description: input.description,
      settingsJson: JSON.stringify(input.settings ?? {}),
      assignedGroup: input.assignedGroup,
    },
  });
  await logAudit({ actor, action: "CREATE_INTUNE_POLICY", targetType: "ConfigurationPolicy", targetId: policy.id, details: policy.name });
  return policy;
}

/** Editing a policy's settings is the real lever behind Acceptance Test 7: change the
 * policy, then re-sync affected devices and watch compliance recompute against the new rule. */
export async function updatePolicySettings(policyId: string, settings: Record<string, unknown>, actor: Operator) {
  const policy = await prisma.configurationPolicy.update({
    where: { id: policyId },
    data: { settingsJson: JSON.stringify(settings) },
  });
  await logAudit({
    actor,
    action: "UPDATE_INTUNE_POLICY",
    targetType: "ConfigurationPolicy",
    targetId: policyId,
    details: `${policy.name} settings updated to ${policy.settingsJson}`,
  });
  return policy;
}

export async function deletePolicy(policyId: string, actor: Operator) {
  const policy = await prisma.configurationPolicy.findUniqueOrThrow({ where: { id: policyId } });
  await prisma.configurationPolicy.delete({ where: { id: policyId } });
  await logAudit({ actor, action: "DELETE_INTUNE_POLICY", targetType: "ConfigurationPolicy", targetId: policyId, details: policy.name });
}
