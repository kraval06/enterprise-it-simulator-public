-- AlterTable
ALTER TABLE "Employee" ADD COLUMN "gpoAppliedAt" DATETIME;
ALTER TABLE "Employee" ADD COLUMN "gpoDrivesJson" TEXT;

-- CreateTable
CREATE TABLE "ShareItem" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "shareId" TEXT NOT NULL,
    "parentId" TEXT,
    "name" TEXT NOT NULL,
    "isFolder" BOOLEAN NOT NULL DEFAULT false,
    "sizeBytes" REAL NOT NULL DEFAULT 0,
    "content" TEXT,
    "inheritPermissions" BOOLEAN NOT NULL DEFAULT true,
    "createdByName" TEXT NOT NULL,
    "modifiedByName" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "modifiedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ShareItem_shareId_fkey" FOREIGN KEY ("shareId") REFERENCES "FileShare" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "ShareItem_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "ShareItem" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "FolderPermission" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "itemId" TEXT NOT NULL,
    "groupId" TEXT NOT NULL,
    "access" TEXT NOT NULL,
    "type" TEXT NOT NULL DEFAULT 'ALLOW',
    CONSTRAINT "FolderPermission_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "ShareItem" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "FolderPermission_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "SecurityGroup" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "ShareAccessLog" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "shareId" TEXT NOT NULL,
    "employeeId" TEXT,
    "userName" TEXT NOT NULL,
    "deviceHostname" TEXT,
    "path" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "result" TEXT NOT NULL,
    "detail" TEXT,
    "at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ShareAccessLog_shareId_fkey" FOREIGN KEY ("shareId") REFERENCES "FileShare" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "DriveMapping" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "employeeId" TEXT NOT NULL,
    "letter" TEXT NOT NULL,
    "uncPath" TEXT NOT NULL,
    "persistent" BOOLEAN NOT NULL DEFAULT true,
    "credentialEmployeeId" TEXT,
    "disconnected" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "DriveMapping_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "AccessRequest" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "ticketId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "shareId" TEXT NOT NULL,
    "level" TEXT NOT NULL,
    "justification" TEXT NOT NULL,
    "comments" TEXT,
    "status" TEXT NOT NULL DEFAULT 'PENDING_APPROVAL',
    "approverEmployeeId" TEXT,
    "decidedById" TEXT,
    "decidedByName" TEXT,
    "decidedAt" DATETIME,
    "decisionNote" TEXT,
    "override" BOOLEAN NOT NULL DEFAULT false,
    "groupId" TEXT,
    "groupName" TEXT,
    "fulfilledAt" DATETIME,
    "fulfilledByName" TEXT,
    "verification" TEXT,
    "durationDays" INTEGER,
    "accessExpiresAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "AccessRequest_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "Ticket" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "AccessRequest_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "AccessRequest_shareId_fkey" FOREIGN KEY ("shareId") REFERENCES "FileShare" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "AccessRequest_approverEmployeeId_fkey" FOREIGN KEY ("approverEmployeeId") REFERENCES "Employee" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "MonitorDevice" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "kind" TEXT NOT NULL,
    "targetId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "groupName" TEXT NOT NULL,
    "site" TEXT NOT NULL,
    "paused" BOOLEAN NOT NULL DEFAULT false,
    "pausedReason" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "MonitorSensor" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "monitorDeviceId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "target" TEXT NOT NULL DEFAULT '',
    "unit" TEXT NOT NULL DEFAULT '',
    "warnThreshold" REAL,
    "critThreshold" REAL,
    "paused" BOOLEAN NOT NULL DEFAULT false,
    "status" TEXT NOT NULL DEFAULT 'UNKNOWN',
    "lastValue" REAL,
    "message" TEXT,
    "lastCheckAt" DATETIME,
    "lastUpAt" DATETIME,
    "lastDownAt" DATETIME,
    "statusSince" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSampleAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "MonitorSensor_monitorDeviceId_fkey" FOREIGN KEY ("monitorDeviceId") REFERENCES "MonitorDevice" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "SensorSample" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "sensorId" TEXT NOT NULL,
    "at" DATETIME NOT NULL,
    "value" REAL,
    "status" TEXT NOT NULL,
    CONSTRAINT "SensorSample_sensorId_fkey" FOREIGN KEY ("sensorId") REFERENCES "MonitorSensor" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "MonitorAlert" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "sensorId" TEXT,
    "deviceName" TEXT NOT NULL,
    "sensorName" TEXT NOT NULL,
    "targetKind" TEXT NOT NULL,
    "targetId" TEXT NOT NULL,
    "severity" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "message" TEXT NOT NULL,
    "diagnostic" TEXT,
    "lastValue" REAL,
    "startedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "recoveredAt" DATETIME,
    "acknowledgedAt" DATETIME,
    "acknowledgedByName" TEXT,
    "ackNote" TEXT,
    "majorIncidentId" TEXT,
    "ticketId" TEXT,
    CONSTRAINT "MonitorAlert_sensorId_fkey" FOREIGN KEY ("sensorId") REFERENCES "MonitorSensor" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_FileShare" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "server" TEXT NOT NULL,
    "uncPath" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "key" TEXT,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "localPath" TEXT NOT NULL DEFAULT '',
    "ownerEmployeeId" TEXT,
    "quotaMB" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "FileShare_ownerEmployeeId_fkey" FOREIGN KEY ("ownerEmployeeId") REFERENCES "Employee" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_FileShare" ("description", "id", "name", "server", "uncPath") SELECT "description", "id", "name", "server", "uncPath" FROM "FileShare";
DROP TABLE "FileShare";
ALTER TABLE "new_FileShare" RENAME TO "FileShare";
CREATE UNIQUE INDEX "FileShare_name_key" ON "FileShare"("name");
CREATE UNIQUE INDEX "FileShare_uncPath_key" ON "FileShare"("uncPath");
CREATE UNIQUE INDEX "FileShare_key_key" ON "FileShare"("key");
CREATE TABLE "new_NetworkResource" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "type" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "ipAddress" TEXT NOT NULL,
    "subnet" TEXT NOT NULL,
    "vlan" INTEGER,
    "status" TEXT NOT NULL DEFAULT 'Online',
    "notes" TEXT,
    "uplinkId" TEXT,
    "dnsRecordIp" TEXT,
    "diskCapacityGB" REAL,
    "diskSystemUsedGB" REAL,
    CONSTRAINT "NetworkResource_uplinkId_fkey" FOREIGN KEY ("uplinkId") REFERENCES "NetworkResource" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_NetworkResource" ("id", "ipAddress", "name", "notes", "status", "subnet", "type", "vlan") SELECT "id", "ipAddress", "name", "notes", "status", "subnet", "type", "vlan" FROM "NetworkResource";
DROP TABLE "NetworkResource";
ALTER TABLE "new_NetworkResource" RENAME TO "NetworkResource";
CREATE UNIQUE INDEX "NetworkResource_name_key" ON "NetworkResource"("name");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

-- CreateIndex
CREATE INDEX "ShareItem_shareId_parentId_idx" ON "ShareItem"("shareId", "parentId");

-- CreateIndex
CREATE UNIQUE INDEX "FolderPermission_itemId_groupId_type_key" ON "FolderPermission"("itemId", "groupId", "type");

-- CreateIndex
CREATE INDEX "ShareAccessLog_shareId_at_idx" ON "ShareAccessLog"("shareId", "at");

-- CreateIndex
CREATE INDEX "ShareAccessLog_at_idx" ON "ShareAccessLog"("at");

-- CreateIndex
CREATE UNIQUE INDEX "DriveMapping_employeeId_letter_key" ON "DriveMapping"("employeeId", "letter");

-- CreateIndex
CREATE UNIQUE INDEX "AccessRequest_ticketId_key" ON "AccessRequest"("ticketId");

-- CreateIndex
CREATE INDEX "AccessRequest_status_idx" ON "AccessRequest"("status");

-- CreateIndex
CREATE UNIQUE INDEX "MonitorDevice_kind_targetId_key" ON "MonitorDevice"("kind", "targetId");

-- CreateIndex
CREATE UNIQUE INDEX "MonitorSensor_monitorDeviceId_type_target_key" ON "MonitorSensor"("monitorDeviceId", "type", "target");

-- CreateIndex
CREATE INDEX "SensorSample_sensorId_at_idx" ON "SensorSample"("sensorId", "at");

-- CreateIndex
CREATE INDEX "SensorSample_at_idx" ON "SensorSample"("at");

-- CreateIndex
CREATE INDEX "MonitorAlert_status_idx" ON "MonitorAlert"("status");

-- CreateIndex
CREATE INDEX "MonitorAlert_targetId_idx" ON "MonitorAlert"("targetId");


-- Existing shares keep their reference-data key so a later rename never recreates them.
UPDATE "FileShare" SET "key" = "name" WHERE "key" IS NULL;
