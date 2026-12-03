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
    "endedProcesses" TEXT NOT NULL DEFAULT '',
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
INSERT INTO "new_Device" ("assignedEmployeeId", "bitlockerRecoveryKey", "complianceStatus", "cpu", "createdAt", "deviceType", "dnsServers", "domainJoined", "encryptionEnabled", "enrollmentDate", "entraDeviceEnabled", "ethernetEnabled", "hostname", "id", "intuneEnrolled", "ipAddress", "lastCheckIn", "lastLogon", "lastUpdateCheck", "macAddress", "onlineStatus", "operatingSystem", "organizationalUnitId", "osVersion", "ramGB", "retired", "staticIp", "storageGB", "updatedAt", "updatesPausedUntil", "wifiEnabled") SELECT "assignedEmployeeId", "bitlockerRecoveryKey", "complianceStatus", "cpu", "createdAt", "deviceType", "dnsServers", "domainJoined", "encryptionEnabled", "enrollmentDate", "entraDeviceEnabled", "ethernetEnabled", "hostname", "id", "intuneEnrolled", "ipAddress", "lastCheckIn", "lastLogon", "lastUpdateCheck", "macAddress", "onlineStatus", "operatingSystem", "organizationalUnitId", "osVersion", "ramGB", "retired", "staticIp", "storageGB", "updatedAt", "updatesPausedUntil", "wifiEnabled" FROM "Device";
DROP TABLE "Device";
ALTER TABLE "new_Device" RENAME TO "Device";
CREATE UNIQUE INDEX "Device_hostname_key" ON "Device"("hostname");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;
