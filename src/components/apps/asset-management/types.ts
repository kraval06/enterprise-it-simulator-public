export type AssetCategory =
  | "LAPTOP"
  | "DESKTOP"
  | "MONITOR"
  | "DOCKING_STATION"
  | "PRINTER"
  | "MOBILE"
  | "NETWORK_SWITCH"
  | "ACCESS_POINT"
  | "SCANNER"
  | "SERVER"
  | "OTHER";

export type AssetStatus = "IN_USE" | "IN_STORAGE" | "IN_REPAIR" | "RETIRED" | "LOST";

export interface AssetListItem {
  id: string;
  assetTag: string;
  serialNumber: string;
  manufacturer: string;
  model: string;
  category: AssetCategory;
  status: AssetStatus;
  location: string;
  purchaseDate: string;
  warrantyExpiration: string;
  notes: string | null;
  assignedEmployee: { id: string; displayName: string; department: { name: string } | null } | null;
  device: { id: string; hostname: string; complianceStatus: string } | null;
}

export interface AssetMaintenanceEvent {
  id: string;
  eventType: string;
  notes: string;
  performedBy: string;
  createdAt: string;
}

export interface AssetDetail extends AssetListItem {
  assignedEmployee: (AssetListItem["assignedEmployee"] & { employeeNumber: string }) | null;
  device: AssetListItem["device"] & { ipAddress: string | null; onlineStatus: string } | null;
  maintenanceHistory: AssetMaintenanceEvent[];
  relatedTickets: { id: string; number: string; shortDescription: string; status: string }[];
}
