-- CreateTable
CREATE TABLE "DevicePeripheral" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "deviceId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "connection" TEXT NOT NULL,
    "connected" BOOLEAN NOT NULL DEFAULT true,
    CONSTRAINT "DevicePeripheral_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "Device" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "DevicePrinter" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "deviceId" TEXT NOT NULL,
    "printerId" TEXT NOT NULL,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    CONSTRAINT "DevicePrinter_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "Device" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "DevicePrinter_printerId_fkey" FOREIGN KEY ("printerId") REFERENCES "Printer" ("id") ON DELETE CASCADE ON UPDATE CASCADE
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
    "remoteDesktopEnabled" BOOLEAN NOT NULL DEFAULT true,
    "displayResolution" TEXT NOT NULL DEFAULT '1920 x 1080',
    "displayScale" INTEGER NOT NULL DEFAULT 100,
    "nightLightEnabled" BOOLEAN NOT NULL DEFAULT false,
    "bluetoothEnabled" BOOLEAN NOT NULL DEFAULT true,
    "settingsInitializedAt" DATETIME,
    "storageGB" INTEGER NOT NULL DEFAULT 256,
    "ramGB" INTEGER NOT NULL DEFAULT 16,
    "cpu" TEXT NOT NULL DEFAULT 'Intel Core i5',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "Device_organizationalUnitId_fkey" FOREIGN KEY ("organizationalUnitId") REFERENCES "OrganizationalUnit" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Device_assignedEmployeeId_fkey" FOREIGN KEY ("assignedEmployeeId") REFERENCES "Employee" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_Device" ("assignedEmployeeId", "bitlockerRecoveryKey", "complianceStatus", "componentStoreCorrupt", "cpu", "createdAt", "deviceType", "dnsServers", "domainJoined", "encryptionEnabled", "endedProcesses", "enrollmentDate", "entraDeviceEnabled", "ethernetEnabled", "hostname", "id", "intuneEnrolled", "ipAddress", "lastCheckIn", "lastLogon", "lastUpdateCheck", "macAddress", "onlineStatus", "operatingSystem", "organizationalUnitId", "osVersion", "ramGB", "retired", "staticIp", "storageGB", "systemFilesCorrupt", "updatedAt", "updatesPausedUntil", "wifiEnabled") SELECT "assignedEmployeeId", "bitlockerRecoveryKey", "complianceStatus", "componentStoreCorrupt", "cpu", "createdAt", "deviceType", "dnsServers", "domainJoined", "encryptionEnabled", "endedProcesses", "enrollmentDate", "entraDeviceEnabled", "ethernetEnabled", "hostname", "id", "intuneEnrolled", "ipAddress", "lastCheckIn", "lastLogon", "lastUpdateCheck", "macAddress", "onlineStatus", "operatingSystem", "organizationalUnitId", "osVersion", "ramGB", "retired", "staticIp", "storageGB", "systemFilesCorrupt", "updatedAt", "updatesPausedUntil", "wifiEnabled" FROM "Device";
DROP TABLE "Device";
ALTER TABLE "new_Device" RENAME TO "Device";
CREATE UNIQUE INDEX "Device_hostname_key" ON "Device"("hostname");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

-- CreateIndex
CREATE UNIQUE INDEX "DevicePeripheral_deviceId_name_key" ON "DevicePeripheral"("deviceId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "DevicePrinter_deviceId_printerId_key" ON "DevicePrinter"("deviceId", "printerId");
