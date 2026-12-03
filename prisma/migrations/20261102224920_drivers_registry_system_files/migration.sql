-- CreateTable
CREATE TABLE "DeviceDriver" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "deviceId" TEXT NOT NULL,
    "instanceId" TEXT NOT NULL,
    "friendlyName" TEXT NOT NULL,
    "deviceClass" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "driverDate" DATETIME NOT NULL,
    "previousVersion" TEXT,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "problemCode" INTEGER NOT NULL DEFAULT 0,
    "installed" BOOLEAN NOT NULL DEFAULT true,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "DeviceDriver_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "Device" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "RegistryValue" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "deviceId" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "data" TEXT NOT NULL,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "RegistryValue_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "Device" ("id") ON DELETE CASCADE ON UPDATE CASCADE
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
    "endedProcesses" TEXT NOT NULL DEFAULT '',
    "updatesPausedUntil" DATETIME,
    "systemFilesCorrupt" BOOLEAN NOT NULL DEFAULT false,
    "componentStoreCorrupt" BOOLEAN NOT NULL DEFAULT false,
    "retired" BOOLEAN NOT NULL DEFAULT false,
    "storageGB" INTEGER NOT NULL DEFAULT 256,
    "ramGB" INTEGER NOT NULL DEFAULT 16,
    "cpu" TEXT NOT NULL DEFAULT 'Intel Core i5',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "Device_organizationalUnitId_fkey" FOREIGN KEY ("organizationalUnitId") REFERENCES "OrganizationalUnit" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Device_assignedEmployeeId_fkey" FOREIGN KEY ("assignedEmployeeId") REFERENCES "Employee" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_Device" ("assignedEmployeeId", "bitlockerRecoveryKey", "complianceStatus", "cpu", "createdAt", "deviceType", "dnsServers", "domainJoined", "encryptionEnabled", "endedProcesses", "enrollmentDate", "entraDeviceEnabled", "ethernetEnabled", "hostname", "id", "intuneEnrolled", "ipAddress", "lastCheckIn", "lastLogon", "lastUpdateCheck", "macAddress", "onlineStatus", "operatingSystem", "organizationalUnitId", "osVersion", "ramGB", "retired", "staticIp", "storageGB", "updatedAt", "updatesPausedUntil", "wifiEnabled") SELECT "assignedEmployeeId", "bitlockerRecoveryKey", "complianceStatus", "cpu", "createdAt", "deviceType", "dnsServers", "domainJoined", "encryptionEnabled", "endedProcesses", "enrollmentDate", "entraDeviceEnabled", "ethernetEnabled", "hostname", "id", "intuneEnrolled", "ipAddress", "lastCheckIn", "lastLogon", "lastUpdateCheck", "macAddress", "onlineStatus", "operatingSystem", "organizationalUnitId", "osVersion", "ramGB", "retired", "staticIp", "storageGB", "updatedAt", "updatesPausedUntil", "wifiEnabled" FROM "Device";
DROP TABLE "Device";
ALTER TABLE "new_Device" RENAME TO "Device";
CREATE UNIQUE INDEX "Device_hostname_key" ON "Device"("hostname");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

-- CreateIndex
CREATE UNIQUE INDEX "DeviceDriver_deviceId_instanceId_key" ON "DeviceDriver"("deviceId", "instanceId");

-- CreateIndex
CREATE UNIQUE INDEX "RegistryValue_deviceId_path_name_key" ON "RegistryValue"("deviceId", "path", "name");
