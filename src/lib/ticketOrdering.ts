/**
 * The one definition of ticket status order, labels, and queue filters — imported by
 * both the tickets API (server-side sort) and Service Desk (client-side display), so
 * they can never drift apart. Pure, no database access.
 *
 * The backend status NEW is shown to people as "Open". ASSIGNED is a real backend
 * status, so it sits between Open and Reopened as the spec asks.
 */
export const STATUS_ORDER = ["NEW", "ASSIGNED", "REOPENED", "IN_PROGRESS", "RESOLVED", "PENDING_USER", "PENDING_APPROVAL", "PENDING_VENDOR", "CLOSED"] as const;
export type TicketStatusValue = (typeof STATUS_ORDER)[number];

export const STATUS_LABELS: Record<TicketStatusValue, string> = {
  NEW: "Open",
  ASSIGNED: "Assigned",
  REOPENED: "Reopened",
  IN_PROGRESS: "In Progress",
  RESOLVED: "Resolved",
  PENDING_USER: "Pending User",
  PENDING_APPROVAL: "Pending Approval",
  PENDING_VENDOR: "Pending Vendor",
  CLOSED: "Closed",
};

const PRIORITY_ORDER = ["P1", "P2", "P3", "P4"];

/** Queue filter values beyond the individual statuses. "" (the default) = every ticket
 * that isn't Closed; ALL includes Closed; ARCHIVED shows only archived tickets. */
export const QUEUE_FILTERS = { DEFAULT: "", ALL: "ALL", ARCHIVED: "ARCHIVED" } as const;

export function statusRank(status: string): number {
  const i = STATUS_ORDER.indexOf(status as TicketStatusValue);
  return i === -1 ? STATUS_ORDER.length : i;
}

/** Status order, then priority (P1 first), then oldest first. */
export function compareTickets(
  a: { status: string; priority: string; createdAt: string | Date },
  b: { status: string; priority: string; createdAt: string | Date }
): number {
  return (
    statusRank(a.status) - statusRank(b.status) ||
    PRIORITY_ORDER.indexOf(a.priority) - PRIORITY_ORDER.indexOf(b.priority) ||
    new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
  );
}

export function sortTickets<T extends { status: string; priority: string; createdAt: string | Date }>(tickets: T[]): T[] {
  return [...tickets].sort(compareTickets);
}
