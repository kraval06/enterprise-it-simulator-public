export interface EmployeeListItem {
  id: string;
  employeeNumber: string;
  firstName: string;
  lastName: string;
  displayName: string;
  jobTitle: string;
  email: string;
  username: string;
  officeLocation: string;
  phoneExtension: string;
  employmentStatus: "ACTIVE" | "ON_LEAVE" | "TERMINATED";
  adEnabled: boolean;
  adLockedOut: boolean;
  entraSynced: boolean;
  entraEnabled: boolean;
  entraMfaRegistered: boolean;
  entraSignInBlocked: boolean;
  department: { id: string; name: string } | null;
  manager: { id: string; displayName: string } | null;
  organizationalUnit: { id: string; name: string; path: string } | null;
  _count: { devices: number; assets: number; ticketsRequested: number };
}

export interface EmployeeDetail extends EmployeeListItem {
  adDistinguishedName: string | null;
  adPasswordLastSet: string;
  adPasswordNeverExpires: boolean;
  adAccountExpires: string | null;
  adLastLogon: string | null;
  adBadPasswordCount: number;
  accountStatus: {
    canSignIn: boolean;
    reasons: string[];
    accountExpired: boolean;
    passwordExpires: string | null;
    passwordExpired: boolean;
    maxPasswordAgeDays: number | null;
    passwordPolicy: string | null;
  };
  entraSessionsRevokedAt: string | null;
  entraRoles: { id: string; roleName: string }[];
  entraObjectId: string | null;
  entraLastSync: string | null;
  reports: { id: string; displayName: string; jobTitle: string }[];
  devices: { id: string; hostname: string; deviceType: string; onlineStatus: string }[];
  assets: { id: string; assetTag: string; manufacturer: string; model: string; category: string; status: string }[];
  groupMemberships: { group: { id: string; name: string; type: string } }[];
  ticketsRequested: {
    id: string;
    number: string;
    shortDescription: string;
    status: string;
    priority: string;
    createdAt: string;
  }[];
  licenseAssignments: { license: { id: string; skuName: string } }[];
  signInLogs: {
    id: string;
    timestamp: string;
    application: string;
    ipAddress: string;
    location: string;
    result: string;
    failureReason: string | null;
    mfaUsed: boolean;
  }[];
}
