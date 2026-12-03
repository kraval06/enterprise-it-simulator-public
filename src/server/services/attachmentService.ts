import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { addActivity } from "@/server/services/ticketService";
import type { Operator } from "@prisma/client";

/** Ticket attachments: size- and type-limited, stored with the ticket, always downloaded (never rendered inline). */
export const MAX_ATTACHMENT_BYTES = 2 * 1024 * 1024;
// The stored (and served) type comes from the extension, never from the client's claim.
const TYPE_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  pdf: "application/pdf",
  txt: "text/plain",
  log: "text/plain",
  csv: "text/csv",
  json: "application/json",
  zip: "application/zip",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

export function sanitizeFileName(name: string) {
  const base = name.split(/[\\/]/).pop() ?? "file";
  return base.replace(/[^\w.\- ()]/g, "_").slice(0, 120) || "file";
}

export async function addAttachment(ticketId: string, file: { name: string; bytes: Uint8Array }, actor: Operator) {
  const ticket = await prisma.ticket.findUniqueOrThrow({ where: { id: ticketId } });
  const fileName = sanitizeFileName(file.name);
  if (!file.bytes.length) throw new Error("The file is empty.");
  if (file.bytes.length > MAX_ATTACHMENT_BYTES) throw new Error(`${fileName} is ${(file.bytes.length / 1048576).toFixed(1)} MB — the limit is 2 MB.`);
  const type = TYPE_BY_EXT[fileName.split(".").pop()!.toLowerCase()];
  if (!type || !fileName.includes(".")) throw new Error(`${fileName}: file type not allowed (images, PDF, text/log/CSV/JSON, Office documents or ZIP).`);
  const a = await prisma.ticketAttachment.create({ data: { ticketId, fileName, contentType: type, sizeBytes: file.bytes.length, data: Buffer.from(file.bytes), uploadedBy: actor.displayName } });
  await addActivity(ticketId, actor.displayName, "Attachment added", `${fileName} (${Math.ceil(file.bytes.length / 1024)} KB)`);
  await logAudit({ actor, action: "TICKET_ATTACHMENT_ADD", targetType: "Ticket", targetId: ticketId, details: `${ticket.number}: ${fileName}` });
  return { id: a.id, fileName: a.fileName, contentType: a.contentType, sizeBytes: a.sizeBytes, uploadedBy: a.uploadedBy, createdAt: a.createdAt };
}

export async function listAttachments(ticketId: string) {
  return prisma.ticketAttachment.findMany({ where: { ticketId }, select: { id: true, fileName: true, contentType: true, sizeBytes: true, uploadedBy: true, createdAt: true }, orderBy: { createdAt: "asc" } });
}

export async function getAttachment(ticketId: string, attachmentId: string) {
  return prisma.ticketAttachment.findFirst({ where: { id: attachmentId, ticketId } });
}

export async function deleteAttachment(ticketId: string, attachmentId: string, actor: Operator) {
  const a = await prisma.ticketAttachment.findFirst({ where: { id: attachmentId, ticketId }, include: { ticket: true } });
  if (!a) throw new Error("Attachment not found.");
  await prisma.ticketAttachment.delete({ where: { id: a.id } });
  await addActivity(ticketId, actor.displayName, "Attachment removed", a.fileName);
  await logAudit({ actor, action: "TICKET_ATTACHMENT_DELETE", targetType: "Ticket", targetId: ticketId, details: `${a.ticket.number}: ${a.fileName}` });
}
