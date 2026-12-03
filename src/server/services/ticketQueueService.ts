import { prisma } from "@/lib/prisma";
import { QUEUE_FILTERS, sortTickets } from "@/lib/ticketOrdering";
import { getActiveSimulationSession } from "@/server/services/simulationService";
import type { Prisma, TicketPriority, TicketStatus } from "@prisma/client";

export interface TicketQueueFilters {
  /** Matches number, short description, category, or requester name. */
  q?: string;
  /** "" (default) = every ticket that isn't Closed; ALL = everything incl. Closed;
   * ARCHIVED = archived only; or one specific status. */
  status?: string;
  priority?: string;
  category?: string;
  requestingEmployeeId?: string;
  /** A technician id, or "unassigned". */
  assignedTechnicianId?: string;
  /** "current" (default) = the running session's tickets; "all" = every session. */
  session?: "current" | "all";
}

/**
 * The Service Desk queue. Sorted by the shared order in src/lib/ticketOrdering.ts
 * (status → priority → oldest first), the same comparator the frontend uses.
 */
export async function listTicketQueue(filters: TicketQueueFilters = {}) {
  const q = filters.q?.trim();
  const status = filters.status ?? QUEUE_FILTERS.DEFAULT;
  const { priority, category, requestingEmployeeId, assignedTechnicianId } = filters;
  const session = (filters.session ?? "current") === "current" ? await getActiveSimulationSession() : null;

  const statusWhere: Prisma.TicketWhereInput =
    status === QUEUE_FILTERS.ARCHIVED
      ? { archived: true }
      : status === QUEUE_FILTERS.ALL
        ? { archived: false }
        : status === QUEUE_FILTERS.DEFAULT
          ? { archived: false, status: { not: "CLOSED" } }
          : { archived: false, status: status as TicketStatus };

  const tickets = await prisma.ticket.findMany({
    where: {
      AND: [
        q
          ? {
              OR: [
                { number: { contains: q } },
                { shortDescription: { contains: q } },
                { category: { contains: q } },
                { requestingEmployee: { displayName: { contains: q } } },
              ],
            }
          : {},
        statusWhere,
        priority ? { priority: priority as TicketPriority } : {},
        category ? { category } : {},
        requestingEmployeeId ? { requestingEmployeeId } : {},
        assignedTechnicianId === "unassigned" ? { assignedTechnicianId: null } : assignedTechnicianId ? { assignedTechnicianId } : {},
        // While a session runs, the queue is that session's tickets (plus any
        // pre-session tickets that were never archived); "all" shows every session.
        session ? { OR: [{ sessionId: session.id }, { sessionId: null }] } : {},
      ],
    },
    include: {
      requestingEmployee: { select: { id: true, displayName: true, department: { select: { name: true } } } },
      assignedTechnician: { select: { id: true, displayName: true } },
      affectedDevice: { select: { id: true, hostname: true } },
      affectedAsset: { select: { id: true, assetTag: true } },
    },
    take: 500,
  });
  return sortTickets(tickets);
}
