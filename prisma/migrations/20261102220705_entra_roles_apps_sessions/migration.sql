-- AlterTable
ALTER TABLE "Employee" ADD COLUMN "entraSessionsRevokedAt" DATETIME;

-- CreateTable
CREATE TABLE "EntraRoleAssignment" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "employeeId" TEXT NOT NULL,
    "roleName" TEXT NOT NULL,
    "assignedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "assignedBy" TEXT NOT NULL,
    CONSTRAINT "EntraRoleAssignment_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "EnterpriseApp" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "publisher" TEXT NOT NULL,
    "ssoMode" TEXT NOT NULL,
    "assignmentRequired" BOOLEAN NOT NULL DEFAULT true,
    "requireCompliantDevice" BOOLEAN NOT NULL DEFAULT false,
    "enabled" BOOLEAN NOT NULL DEFAULT true
);

-- CreateTable
CREATE TABLE "EnterpriseAppAssignment" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "appId" TEXT NOT NULL,
    "employeeId" TEXT,
    "groupId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "EnterpriseAppAssignment_appId_fkey" FOREIGN KEY ("appId") REFERENCES "EnterpriseApp" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "EnterpriseAppAssignment_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "EnterpriseAppAssignment_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "SecurityGroup" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_Device" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "hostname" TEXT NOT NULL,
    "deviceType" TEXT NOT NULL DEFAULT 'WINDOWS_LAPTOP',
    "operatingSystem" TEXT NOT NULL DEFAULT 'Windows 11 Pro',
    "osVersion" TEXT NOT NULL DEFAULT '23H2',
    "domainJoined" BOOLEAN NOT NULL DEFAULT true,
    "organizationalUnitId" TEXT,
    "assignedEmployeeId" TEXT,
    "ipAddress" TEXT,
    "macAddress" TEXT,
    "dnsServers" TEXT NOT NULL DEFAULT '10.10.1.10,10.10.1.11',
    "staticIp" BOOLEAN NOT NULL DEFAULT false,
    "ethernetEnabled" BOOLEAN NOT NULL DEFAULT true,
    "wifiEnabled" BOOLEAN NOT NULL DEFAULT true,
    "onlineStatus" TEXT NOT NULL DEFAULT 'ONLINE',
    "lastLogon" DATETIME,
    "intuneEnrolled" BOOLEAN NOT NULL DEFAULT true,
    "enrollmentDate" DATETIME,
    "lastCheckIn" DATETIME,
    "complianceStatus" TEXT NOT NULL DEFAULT 'COMPLIANT',
    "encryptionEnabled" BOOLEAN NOT NULL DEFAULT true,
    "bitlockerRecoveryKey" TEXT,
    "lastUpdateCheck" DATETIME,
    "entraDeviceEnabled" BOOLEAN NOT NULL DEFAULT true,
    "updatesPausedUntil" DATETIME,
    "retired" BOOLEAN NOT NULL DEFAULT false,
    "storageGB" INTEGER NOT NULL DEFAULT 256,
    "ramGB" INTEGER NOT NULL DEFAULT 16,
    "cpu" TEXT NOT NULL DEFAULT 'Intel Core i5',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "Device_organizationalUnitId_fkey" FOREIGN KEY ("organizationalUnitId") REFERENCES "OrganizationalUnit" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Device_assignedEmployeeId_fkey" FOREIGN KEY ("assignedEmployeeId") REFERENCES "Employee" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_Device" ("assignedEmployeeId", "bitlockerRecoveryKey", "complianceStatus", "cpu", "createdAt", "deviceType", "dnsServers", "domainJoined", "encryptionEnabled", "enrollmentDate", "ethernetEnabled", "hostname", "id", "intuneEnrolled", "ipAddress", "lastCheckIn", "lastLogon", "lastUpdateCheck", "macAddress", "onlineStatus", "operatingSystem", "organizationalUnitId", "osVersion", "ramGB", "retired", "staticIp", "storageGB", "updatedAt", "updatesPausedUntil", "wifiEnabled") SELECT "assignedEmployeeId", "bitlockerRecoveryKey", "complianceStatus", "cpu", "createdAt", "deviceType", "dnsServers", "domainJoined", "encryptionEnabled", "enrollmentDate", "ethernetEnabled", "hostname", "id", "intuneEnrolled", "ipAddress", "lastCheckIn", "lastLogon", "lastUpdateCheck", "macAddress", "onlineStatus", "operatingSystem", "organizationalUnitId", "osVersion", "ramGB", "retired", "staticIp", "storageGB", "updatedAt", "updatesPausedUntil", "wifiEnabled" FROM "Device";
DROP TABLE "Device";
ALTER TABLE "new_Device" RENAME TO "Device";
CREATE UNIQUE INDEX "Device_hostname_key" ON "Device"("hostname");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

-- CreateIndex
CREATE UNIQUE INDEX "EntraRoleAssignment_employeeId_roleName_key" ON "EntraRoleAssignment"("employeeId", "roleName");

-- CreateIndex
CREATE UNIQUE INDEX "EnterpriseApp_name_key" ON "EnterpriseApp"("name");
