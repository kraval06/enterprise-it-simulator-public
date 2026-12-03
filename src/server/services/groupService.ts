import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import type { GroupType, Operator } from "@prisma/client";

export async function createGroup(
  input: { name: string; type: GroupType; description?: string },
  actor: Operator
) {
  const group = await prisma.securityGroup.create({
    data: { name: input.name, type: input.type, description: input.description },
  });
  await logAudit({ actor, action: "CREATE_GROUP", targetType: "SecurityGroup", targetId: group.id, details: group.name });
  return group;
}

export async function addGroupMember(groupId: string, employeeId: string, actor: Operator) {
  const [group, employee] = await Promise.all([
    prisma.securityGroup.findUniqueOrThrow({ where: { id: groupId } }),
    prisma.employee.findUniqueOrThrow({ where: { id: employeeId } }),
  ]);
  const existing = await prisma.groupMembership.findUnique({
    where: { employeeId_groupId: { employeeId, groupId } },
  });
  if (existing) {
    throw new Error(`${employee.displayName} is already a member of ${group.name}.`);
  }
  const membership = await prisma.groupMembership.create({ data: { employeeId, groupId } });
  await logAudit({
    actor,
    action: "ADD_GROUP_MEMBER",
    targetType: "SecurityGroup",
    targetId: groupId,
    details: `Added ${employee.displayName} to ${group.name}`,
    relatedId: employeeId,
  });
  return membership;
}

export async function removeGroupMember(groupId: string, employeeId: string, actor: Operator) {
  const [group, employee] = await Promise.all([
    prisma.securityGroup.findUniqueOrThrow({ where: { id: groupId } }),
    prisma.employee.findUniqueOrThrow({ where: { id: employeeId } }),
  ]);
  await prisma.groupMembership.delete({ where: { employeeId_groupId: { employeeId, groupId } } });
  await logAudit({
    actor,
    action: "REMOVE_GROUP_MEMBER",
    targetType: "SecurityGroup",
    targetId: groupId,
    details: `Removed ${employee.displayName} from ${group.name}`,
    relatedId: employeeId,
  });
}

export async function deleteGroup(groupId: string, actor: Operator) {
  const group = await prisma.securityGroup.findUniqueOrThrow({ where: { id: groupId } });
  await prisma.securityGroup.delete({ where: { id: groupId } });
  await logAudit({ actor, action: "DELETE_GROUP", targetType: "SecurityGroup", targetId: groupId, details: group.name });
}

/**
 * Group nesting (AGDLP): `child` becomes a member of `parent`, so everyone in child gets
 * what parent is granted. Refuses cycles, distribution groups and duplicates.
 */
export async function addNestedGroup(parentGroupId: string, childGroupId: string, actor: Operator) {
  if (parentGroupId === childGroupId) throw new Error("A group can't be a member of itself.");
  const [parent, child] = await Promise.all([prisma.securityGroup.findUniqueOrThrow({ where: { id: parentGroupId } }), prisma.securityGroup.findUniqueOrThrow({ where: { id: childGroupId } })]);
  if (parent.type !== "SECURITY" || child.type !== "SECURITY") throw new Error("Only security groups can be nested for permissions.");
  if (await prisma.nestedGroupMembership.findUnique({ where: { parentGroupId_childGroupId: { parentGroupId, childGroupId } } })) throw new Error(`${child.name} is already a member of ${parent.name}.`);
  // Would parent end up inside child? Walk child's descendants... i.e. parent's ancestors must not include child.
  const seen = new Set<string>();
  const stack = [parentGroupId];
  while (stack.length) {
    const id = stack.pop()!;
    if (id === childGroupId) throw new Error(`${parent.name} is already (indirectly) a member of ${child.name}; nesting it back would create a loop.`);
    if (seen.has(id)) continue;
    seen.add(id);
    for (const n of await prisma.nestedGroupMembership.findMany({ where: { childGroupId: id }, select: { parentGroupId: true } })) stack.push(n.parentGroupId);
  }
  await prisma.nestedGroupMembership.create({ data: { parentGroupId, childGroupId } });
  await logAudit({ actor, action: "ADD_NESTED_GROUP", targetType: "SecurityGroup", targetId: parentGroupId, relatedId: childGroupId, details: `Added group ${child.name} to ${parent.name}` });
}

export async function removeNestedGroup(parentGroupId: string, childGroupId: string, actor: Operator) {
  const link = await prisma.nestedGroupMembership.findUnique({ where: { parentGroupId_childGroupId: { parentGroupId, childGroupId } }, include: { parentGroup: true, childGroup: true } });
  if (!link) throw new Error("That group isn't a member.");
  await prisma.nestedGroupMembership.delete({ where: { id: link.id } });
  await logAudit({ actor, action: "REMOVE_NESTED_GROUP", targetType: "SecurityGroup", targetId: parentGroupId, relatedId: childGroupId, details: `Removed group ${link.childGroup.name} from ${link.parentGroup.name}` });
}
