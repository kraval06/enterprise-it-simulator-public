export interface OUNode {
  id: string;
  name: string;
  path: string;
  parentId: string | null;
  children?: OUNode[];
}

export interface GroupListItem {
  id: string;
  name: string;
  type: "SECURITY" | "DISTRIBUTION";
  description: string | null;
  _count: { members: number };
}

export interface GroupDetail {
  id: string;
  name: string;
  type: "SECURITY" | "DISTRIBUTION";
  description: string | null;
  members: {
    employee: { id: string; displayName: string; jobTitle: string; department: { name: string } | null };
  }[];
  parentOfNested: { childGroup: { id: string; name: string } }[];
  childOfNested: { parentGroup: { id: string; name: string } }[];
}

export interface GpoListItem {
  id: string;
  name: string;
  description: string | null;
  settingsJson: string;
  createdAt: string;
  links: { ou: { id: string; name: string; path: string } }[];
}

export interface DeviceListItem {
  id: string;
  hostname: string;
  deviceType: string;
  onlineStatus: string;
  ipAddress: string | null;
  organizationalUnit: { id: string; name: string; path: string } | null;
  assignedEmployee: { id: string; displayName: string } | null;
  asset: { id: string; assetTag: string; manufacturer: string; model: string } | null;
}
