export interface DeviceListItem {
  id: string;
  hostname: string;
  deviceType: string;
  operatingSystem: string;
  osVersion: string;
  onlineStatus: string;
  complianceStatus: "COMPLIANT" | "NONCOMPLIANT" | "IN_GRACE_PERIOD" | "NOT_EVALUATED" | "UNKNOWN";
  intuneEnrolled: boolean;
  retired: boolean;
  lastCheckIn: string | null;
  ipAddress: string | null;
  assignedEmployee: { id: string; displayName: string } | null;
  organizationalUnit: { id: string; name: string; path: string } | null;
  asset: { id: string; assetTag: string; manufacturer: string; model: string } | null;
}

export interface PolicyCheck {
  policyName: string;
  policyType: string;
  compliant: boolean;
  reason: string;
}

export interface DeviceDetail extends DeviceListItem {
  encryptionEnabled: boolean;
  bitlockerRecoveryKey: string | null;
  storageGB: number;
  ramGB: number;
  cpu: string;
  enrollmentDate: string | null;
  lastUpdateCheck: string | null;
  ethernetEnabled: boolean;
  wifiEnabled: boolean;
  dnsServers: string;
  domainJoined: boolean;
  remoteDesktopEnabled: boolean;
  macAddress: string | null;
  asset: (DeviceListItem["asset"] & { id: string }) | null;
  services: { id: string; serviceName: string; displayName: string; status: string; startType: string }[];
  eventLogs: { id: string; timestamp: string; level: string; source: string; eventId: number; message: string }[];
  installedApps: { id: string; appName: string; version: string; status: string; errorMessage: string | null }[];
  affectedTickets: { id: string; number: string; shortDescription: string; status: string }[];
}
