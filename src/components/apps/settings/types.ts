export interface SettingsDevice {
  id: string;
  hostname: string;
  deviceType: string;
  operatingSystem: string;
  osVersion: string;
  domainJoined: boolean;
  ipAddress: string | null;
  macAddress: string | null;
  dnsServers: string;
  staticIp: boolean;
  ethernetEnabled: boolean;
  wifiEnabled: boolean;
  onlineStatus: string;
  intuneEnrolled: boolean;
  complianceStatus: string;
  encryptionEnabled: boolean;
  storageGB: number;
  ramGB: number;
  cpu: string;
  lastCheckIn: string | null;
  lastLogon: string | null;
  remoteDesktopEnabled: boolean;
  assignedEmployee: { id: string; displayName: string; employeeNumber: string; username: string; jobTitle: string; adEnabled: boolean; adLockedOut: boolean; entraMfaRegistered: boolean } | null;
  organizationalUnit: { id: string; name: string; path: string } | null;
  asset: { assetTag: string; manufacturer: string; model: string; serialNumber: string } | null;
  services: { serviceName: string; displayName: string; status: string; startType: string }[];
  installedApps: { id: string; appName: string; version: string; status: string; installedAt: string | null; errorMessage: string | null }[];
  firewallRules: { id: string; name: string; direction: string; action: string; enabled: boolean; protocol: string; localPort: string | null }[];
  localUsers: { id: string; username: string; fullName: string; enabled: boolean; isLocalAdmin: boolean }[];
}

export interface PageProps {
  device: SettingsDevice;
  reload: () => Promise<void>;
  /** Bumps whenever anything in this remote session changes the device. */
  revision: number;
}
