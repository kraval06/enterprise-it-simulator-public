import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import type { Operator } from "@prisma/client";

export async function clearPrintQueue(printerId: string, actor: Operator) {
  const printer = await prisma.printer.update({ where: { id: printerId }, data: { queuedJobs: 0 } });
  await logAudit({ actor, action: "PRINTER_CLEAR_QUEUE", targetType: "Printer", targetId: printerId, details: `${printer.name} print queue cleared` });
  return printer;
}

/** Restarting the print spooler clears any stuck Error status and jams, mirroring real behavior. */
export async function restartPrintSpooler(printerId: string, actor: Operator) {
  const printer = await prisma.printer.update({
    where: { id: printerId },
    data: { spoolerRunning: true, status: "Online", queuedJobs: 0 },
  });
  await logAudit({ actor, action: "PRINTER_RESTART_SPOOLER", targetType: "Printer", targetId: printerId, details: `${printer.name} spooler restarted — queue cleared, status Online` });
  return printer;
}

export async function setPrinterStatus(printerId: string, status: "Online" | "Offline", actor: Operator) {
  const printer = await prisma.printer.update({ where: { id: printerId }, data: { status } });
  await logAudit({ actor, action: "PRINTER_STATUS_CHANGE", targetType: "Printer", targetId: printerId, details: `${printer.name} set to ${status}` });
  return printer;
}

/** Reinstalling the driver clears a corrupted-driver-induced Error state. */
export async function reinstallPrinterDriver(printerId: string, actor: Operator) {
  const printer = await prisma.printer.update({
    where: { id: printerId },
    data: { status: "Online", spoolerRunning: true },
  });
  await logAudit({ actor, action: "PRINTER_REINSTALL_DRIVER", targetType: "Printer", targetId: printerId, details: `${printer.name} driver (${printer.driverName}) reinstalled` });
  return printer;
}
