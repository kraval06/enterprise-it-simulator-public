export interface TicketListItem {
  id: string;
  number: string;
  type: string;
  shortDescription: string;
  category: string;
  priority: "P1" | "P2" | "P3" | "P4";
  status: string;
  assignmentGroup: string;
  source: string;
  createdAt: string;
  slaDeadline: string;
  autoCloseAt: string | null;
  archived: boolean;
  archiveReason: string | null;
  scenarioId: string | null;
  majorIncidentId: string | null;
  difficulty: string | null;
  reopenCount: number;
  requestingEmployee: { id: string; displayName: string; firstName: string; department: { name: string } | null; deletedAt?: string | null };
  assignedTechnician: { id: string; displayName: string } | null;
  affectedDevice: { id: string; hostname: string } | null;
  affectedAsset: { id: string; assetTag: string } | null;
}

export interface TicketComment {
  id: string;
  authorType: string;
  authorName: string;
  body: string;
  visibility: "INTERNAL" | "CUSTOMER";
  createdAt: string;
}

export interface TicketActivity {
  id: string;
  timestamp: string;
  actor: string;
  action: string;
  details: string | null;
}

export interface TicketDetail extends TicketListItem {
  description: string;
  subcategory: string | null;
  impact: string;
  urgency: string;
  location: string | null;
  resolutionNotes: string | null;
  resolvedByType: "SYSTEM" | "TECHNICIAN" | "AUTOMATION" | null;
  resolvedByName: string | null;
  correctiveActionByName: string | null;
  resolutionNotesBy: string | null;
  intakeMatch: "EXISTING_FAULT" | "SIMULATED_FAULT" | "MANUAL_TRIAGE" | null;
  linkedTicket: { id: string; number: string; status: string } | null;
  autoResolveSuspended: boolean;
  resolutionCheck: string | null;
  resolutionVerified: boolean;
  resolvedAt: string | null;
  closedAt: string | null;
  comments: TicketComment[];
  activity: TicketActivity[];
  kbLinks: { article: { id: string; articleId: string; title: string } }[];
}
