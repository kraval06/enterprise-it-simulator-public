-- AlterTable
ALTER TABLE "SimulationSession" ADD COLUMN "actionsAssessedAt" DATETIME;
ALTER TABLE "SimulationSession" ADD COLUMN "technicianEmployeeId" TEXT;

-- CreateTable
CREATE TABLE "EmployeeNotification" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "employeeId" TEXT NOT NULL,
    "incidentId" TEXT,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "readAt" DATETIME,
    CONSTRAINT "EmployeeNotification_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "EmployeeNotification_incidentId_fkey" FOREIGN KEY ("incidentId") REFERENCES "MajorIncident" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "InfraService" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "resourceId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'Running',
    "blocker" TEXT,
    "blockerFix" TEXT,
    "failsAt" DATETIME,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "InfraService_resourceId_fkey" FOREIGN KEY ("resourceId") REFERENCES "NetworkResource" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "InfraCertificate" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "resourceId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "issuedAt" DATETIME NOT NULL,
    "expiresAt" DATETIME NOT NULL,
    CONSTRAINT "InfraCertificate_resourceId_fkey" FOREIGN KEY ("resourceId") REFERENCES "NetworkResource" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "InfraEvent" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "resourceId" TEXT NOT NULL,
    "timestamp" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "level" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "eventId" INTEGER NOT NULL,
    "message" TEXT NOT NULL,
    CONSTRAINT "InfraEvent_resourceId_fkey" FOREIGN KEY ("resourceId") REFERENCES "NetworkResource" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "MajorIncident" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "number" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "severity" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'INVESTIGATING',
    "scenarioId" TEXT NOT NULL,
    "sessionId" TEXT,
    "rootCheck" TEXT NOT NULL,
    "rootCauseSummary" TEXT NOT NULL,
    "identifiedCause" TEXT,
    "identifiedById" TEXT,
    "ownerId" TEXT,
    "ownerName" TEXT,
    "departmentsJson" TEXT NOT NULL DEFAULT '[]',
    "servicesJson" TEXT NOT NULL DEFAULT '[]',
    "affectedEmployees" INTEGER NOT NULL DEFAULT 0,
    "affectedDevices" INTEGER NOT NULL DEFAULT 0,
    "recurrences" INTEGER NOT NULL DEFAULT 0,
    "startedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "identifiedAt" DATETIME,
    "restoredAt" DATETIME,
    "resolvedAt" DATETIME,
    "closedAt" DATETIME,
    CONSTRAINT "MajorIncident_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "SimulationSession" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "MajorIncidentUpdate" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "incidentId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "authorName" TEXT NOT NULL,
    "recipients" INTEGER NOT NULL DEFAULT 0,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "MajorIncidentUpdate_incidentId_fkey" FOREIGN KEY ("incidentId") REFERENCES "MajorIncident" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "MajorIncidentAffected" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "incidentId" TEXT NOT NULL,
    "employeeId" TEXT,
    "deviceId" TEXT,
    CONSTRAINT "MajorIncidentAffected_incidentId_fkey" FOREIGN KEY ("incidentId") REFERENCES "MajorIncident" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "DeviceComponent" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "deviceId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "partNumber" TEXT NOT NULL,
    "spec" TEXT NOT NULL,
    "serialNumber" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'OK',
    "metricsJson" TEXT NOT NULL DEFAULT '{}',
    "faultNote" TEXT,
    "installedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "replacements" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "DeviceComponent_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "Device" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "SparePart" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "partNumber" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "compatibleModels" TEXT NOT NULL,
    "spec" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL DEFAULT 0,
    "reserved" INTEGER NOT NULL DEFAULT 0,
    "location" TEXT NOT NULL,
    "condition" TEXT NOT NULL DEFAULT 'New',
    "unitCost" REAL NOT NULL DEFAULT 0,
    "onOrderQty" INTEGER NOT NULL DEFAULT 0,
    "expectedAt" DATETIME
);

-- CreateTable
CREATE TABLE "RepairWorkOrder" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "number" TEXT NOT NULL,
    "ticketId" TEXT,
    "sessionId" TEXT,
    "employeeId" TEXT,
    "deviceId" TEXT NOT NULL,
    "assetId" TEXT,
    "componentId" TEXT,
    "componentKind" TEXT NOT NULL,
    "repairType" TEXT NOT NULL DEFAULT 'REPLACE',
    "faultDescription" TEXT NOT NULL,
    "diagnosticFindings" TEXT,
    "assignedTechnician" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'AWAITING_DIAGNOSIS',
    "startedAt" DATETIME,
    "completedAt" DATETIME,
    "verificationPassed" BOOLEAN,
    "verificationJson" TEXT,
    "cost" REAL NOT NULL DEFAULT 0,
    "misdiagnosed" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "RepairWorkOrder_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "Ticket" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "RepairWorkOrder_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "SimulationSession" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "RepairWorkOrder_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "RepairWorkOrder_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "Device" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "RepairWorkOrder_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "Asset" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "RepairWorkOrder_componentId_fkey" FOREIGN KEY ("componentId") REFERENCES "DeviceComponent" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "PartReservation" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "workOrderId" TEXT NOT NULL,
    "partId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'RESERVED',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "PartReservation_workOrderId_fkey" FOREIGN KEY ("workOrderId") REFERENCES "RepairWorkOrder" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "PartReservation_partId_fkey" FOREIGN KEY ("partId") REFERENCES "SparePart" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "HardwareDiagnosticRun" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "deviceId" TEXT NOT NULL,
    "workOrderId" TEXT,
    "passed" BOOLEAN NOT NULL,
    "resultsJson" TEXT NOT NULL,
    "actorName" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "HardwareDiagnosticRun_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "Device" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "DeviceIssue" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "deviceId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "detail" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "clearedAt" DATETIME,
    "clearedBy" TEXT,
    CONSTRAINT "DeviceIssue_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "Device" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "EmployeeMailbox" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "employeeId" TEXT NOT NULL,
    "usedGB" REAL NOT NULL DEFAULT 12,
    "quotaGB" REAL NOT NULL DEFAULT 50,
    "archiveEnabled" BOOLEAN NOT NULL DEFAULT false,
    "forwardingAddress" TEXT,
    "delegates" TEXT NOT NULL DEFAULT '',
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "EmployeeMailbox_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "TechnicianMistake" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "sessionId" TEXT,
    "actorId" TEXT,
    "actorName" TEXT NOT NULL,
    "auditEventId" TEXT,
    "kind" TEXT NOT NULL,
    "risk" TEXT NOT NULL,
    "severity" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "targetType" TEXT NOT NULL,
    "targetId" TEXT,
    "check" TEXT,
    "secondaryTicketId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "correctedAt" DATETIME,
    "downtimeMs" INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT "TechnicianMistake_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "SimulationSession" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_Asset" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "assetTag" TEXT NOT NULL,
    "serialNumber" TEXT NOT NULL,
    "manufacturer" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "purchaseDate" DATETIME NOT NULL,
    "warrantyExpiration" DATETIME NOT NULL,
    "location" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'IN_USE',
    "notes" TEXT,
    "conditionRating" TEXT NOT NULL DEFAULT 'Good',
    "totalRepairCost" REAL NOT NULL DEFAULT 0,
    "assignedEmployeeId" TEXT,
    "deviceId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "Asset_assignedEmployeeId_fkey" FOREIGN KEY ("assignedEmployeeId") REFERENCES "Employee" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Asset_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "Device" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_Asset" ("assetTag", "assignedEmployeeId", "category", "createdAt", "deviceId", "id", "location", "manufacturer", "model", "notes", "purchaseDate", "serialNumber", "status", "updatedAt", "warrantyExpiration") SELECT "assetTag", "assignedEmployeeId", "category", "createdAt", "deviceId", "id", "location", "manufacturer", "model", "notes", "purchaseDate", "serialNumber", "status", "updatedAt", "warrantyExpiration" FROM "Asset";
DROP TABLE "Asset";
ALTER TABLE "new_Asset" RENAME TO "Asset";
CREATE UNIQUE INDEX "Asset_assetTag_key" ON "Asset"("assetTag");
CREATE UNIQUE INDEX "Asset_serialNumber_key" ON "Asset"("serialNumber");
CREATE UNIQUE INDEX "Asset_deviceId_key" ON "Asset"("deviceId");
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
    "ethernetCableConnected" BOOLEAN NOT NULL DEFAULT true,
    "storageGB" INTEGER NOT NULL DEFAULT 256,
    "ramGB" INTEGER NOT NULL DEFAULT 16,
    "cpu" TEXT NOT NULL DEFAULT 'Intel Core i5',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "Device_organizationalUnitId_fkey" FOREIGN KEY ("organizationalUnitId") REFERENCES "OrganizationalUnit" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Device_assignedEmployeeId_fkey" FOREIGN KEY ("assignedEmployeeId") REFERENCES "Employee" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_Device" ("assignedEmployeeId", "bitlockerRecoveryKey", "bluetoothEnabled", "complianceStatus", "componentStoreCorrupt", "cpu", "createdAt", "deviceType", "displayResolution", "displayScale", "dnsServers", "domainJoined", "encryptionEnabled", "endedProcesses", "enrollmentDate", "entraDeviceEnabled", "ethernetEnabled", "hostname", "id", "intuneEnrolled", "ipAddress", "lastCheckIn", "lastLogon", "lastUpdateCheck", "macAddress", "nightLightEnabled", "onlineStatus", "operatingSystem", "organizationalUnitId", "osVersion", "ramGB", "remoteDesktopEnabled", "retired", "settingsInitializedAt", "staticIp", "storageGB", "systemFilesCorrupt", "updatedAt", "updatesPausedUntil", "wifiEnabled") SELECT "assignedEmployeeId", "bitlockerRecoveryKey", "bluetoothEnabled", "complianceStatus", "componentStoreCorrupt", "cpu", "createdAt", "deviceType", "displayResolution", "displayScale", "dnsServers", "domainJoined", "encryptionEnabled", "endedProcesses", "enrollmentDate", "entraDeviceEnabled", "ethernetEnabled", "hostname", "id", "intuneEnrolled", "ipAddress", "lastCheckIn", "lastLogon", "lastUpdateCheck", "macAddress", "nightLightEnabled", "onlineStatus", "operatingSystem", "organizationalUnitId", "osVersion", "ramGB", "remoteDesktopEnabled", "retired", "settingsInitializedAt", "staticIp", "storageGB", "systemFilesCorrupt", "updatedAt", "updatesPausedUntil", "wifiEnabled" FROM "Device";
DROP TABLE "Device";
ALTER TABLE "new_Device" RENAME TO "Device";
CREATE UNIQUE INDEX "Device_hostname_key" ON "Device"("hostname");
CREATE TABLE "new_DeviceDriver" (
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
    "manufacturer" TEXT,
    "hardwareId" TEXT,
    "pendingVersion" TEXT,
    "hardwareFailed" BOOLEAN NOT NULL DEFAULT false,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "DeviceDriver_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "Device" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
INSERT INTO "new_DeviceDriver" ("deviceClass", "deviceId", "driverDate", "enabled", "friendlyName", "id", "installed", "instanceId", "previousVersion", "problemCode", "provider", "updatedAt", "version") SELECT "deviceClass", "deviceId", "driverDate", "enabled", "friendlyName", "id", "installed", "instanceId", "previousVersion", "problemCode", "provider", "updatedAt", "version" FROM "DeviceDriver";
DROP TABLE "DeviceDriver";
ALTER TABLE "new_DeviceDriver" RENAME TO "DeviceDriver";
CREATE UNIQUE INDEX "DeviceDriver_deviceId_instanceId_key" ON "DeviceDriver"("deviceId", "instanceId");
CREATE TABLE "new_Ticket" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "number" TEXT NOT NULL,
    "type" TEXT NOT NULL DEFAULT 'INC',
    "shortDescription" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "subcategory" TEXT,
    "priority" TEXT NOT NULL DEFAULT 'P3',
    "impact" TEXT NOT NULL DEFAULT 'Medium',
    "urgency" TEXT NOT NULL DEFAULT 'Medium',
    "status" TEXT NOT NULL DEFAULT 'NEW',
    "assignmentGroup" TEXT NOT NULL DEFAULT 'Service Desk',
    "source" TEXT NOT NULL DEFAULT 'MANUAL',
    "assignedTechnicianId" TEXT,
    "requestingEmployeeId" TEXT NOT NULL,
    "affectedDeviceId" TEXT,
    "affectedAssetId" TEXT,
    "location" TEXT,
    "slaDeadline" DATETIME NOT NULL,
    "resolutionNotes" TEXT,
    "resolutionCheck" TEXT,
    "resolutionVerified" BOOLEAN NOT NULL DEFAULT false,
    "sessionId" TEXT,
    "scenarioId" TEXT,
    "scenarioDataJson" TEXT,
    "difficulty" TEXT,
    "autoCloseAt" DATETIME,
    "reopenCount" INTEGER NOT NULL DEFAULT 0,
    "majorIncidentId" TEXT,
    "archived" BOOLEAN NOT NULL DEFAULT false,
    "archivedAt" DATETIME,
    "archiveReason" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    "resolvedAt" DATETIME,
    "closedAt" DATETIME,
    CONSTRAINT "Ticket_assignedTechnicianId_fkey" FOREIGN KEY ("assignedTechnicianId") REFERENCES "Operator" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Ticket_requestingEmployeeId_fkey" FOREIGN KEY ("requestingEmployeeId") REFERENCES "Employee" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "Ticket_affectedDeviceId_fkey" FOREIGN KEY ("affectedDeviceId") REFERENCES "Device" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Ticket_affectedAssetId_fkey" FOREIGN KEY ("affectedAssetId") REFERENCES "Asset" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Ticket_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "SimulationSession" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Ticket_majorIncidentId_fkey" FOREIGN KEY ("majorIncidentId") REFERENCES "MajorIncident" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_Ticket" ("affectedAssetId", "affectedDeviceId", "archiveReason", "archived", "archivedAt", "assignedTechnicianId", "assignmentGroup", "autoCloseAt", "category", "closedAt", "createdAt", "description", "difficulty", "id", "impact", "location", "number", "priority", "reopenCount", "requestingEmployeeId", "resolutionCheck", "resolutionNotes", "resolutionVerified", "resolvedAt", "scenarioDataJson", "scenarioId", "sessionId", "shortDescription", "slaDeadline", "source", "status", "subcategory", "type", "updatedAt", "urgency") SELECT "affectedAssetId", "affectedDeviceId", "archiveReason", "archived", "archivedAt", "assignedTechnicianId", "assignmentGroup", "autoCloseAt", "category", "closedAt", "createdAt", "description", "difficulty", "id", "impact", "location", "number", "priority", "reopenCount", "requestingEmployeeId", "resolutionCheck", "resolutionNotes", "resolutionVerified", "resolvedAt", "scenarioDataJson", "scenarioId", "sessionId", "shortDescription", "slaDeadline", "source", "status", "subcategory", "type", "updatedAt", "urgency" FROM "Ticket";
DROP TABLE "Ticket";
ALTER TABLE "new_Ticket" RENAME TO "Ticket";
CREATE UNIQUE INDEX "Ticket_number_key" ON "Ticket"("number");
CREATE TABLE "new_TicketGeneratorState" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "minIntervalSeconds" INTEGER NOT NULL DEFAULT 180,
    "maxIntervalSeconds" INTEGER NOT NULL DEFAULT 420,
    "lastGeneratedAt" DATETIME,
    "totalGenerated" INTEGER NOT NULL DEFAULT 0,
    "workloadConfigJson" TEXT,
    "excludeStaffRequesters" BOOLEAN NOT NULL DEFAULT true,
    "updatedAt" DATETIME NOT NULL
);
INSERT INTO "new_TicketGeneratorState" ("enabled", "id", "lastGeneratedAt", "maxIntervalSeconds", "minIntervalSeconds", "totalGenerated", "updatedAt", "workloadConfigJson") SELECT "enabled", "id", "lastGeneratedAt", "maxIntervalSeconds", "minIntervalSeconds", "totalGenerated", "updatedAt", "workloadConfigJson" FROM "TicketGeneratorState";
DROP TABLE "TicketGeneratorState";
ALTER TABLE "new_TicketGeneratorState" RENAME TO "TicketGeneratorState";
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

-- CreateIndex
CREATE INDEX "EmployeeNotification_employeeId_createdAt_idx" ON "EmployeeNotification"("employeeId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "InfraService_resourceId_name_key" ON "InfraService"("resourceId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "InfraCertificate_resourceId_name_key" ON "InfraCertificate"("resourceId", "name");

-- CreateIndex
CREATE INDEX "InfraEvent_resourceId_timestamp_idx" ON "InfraEvent"("resourceId", "timestamp");

-- CreateIndex
CREATE UNIQUE INDEX "MajorIncident_number_key" ON "MajorIncident"("number");

-- CreateIndex
CREATE INDEX "MajorIncidentAffected_incidentId_idx" ON "MajorIncidentAffected"("incidentId");

-- CreateIndex
CREATE UNIQUE INDEX "MajorIncidentAffected_incidentId_employeeId_deviceId_key" ON "MajorIncidentAffected"("incidentId", "employeeId", "deviceId");

-- CreateIndex
CREATE UNIQUE INDEX "DeviceComponent_deviceId_kind_key" ON "DeviceComponent"("deviceId", "kind");

-- CreateIndex
CREATE UNIQUE INDEX "SparePart_partNumber_key" ON "SparePart"("partNumber");

-- CreateIndex
CREATE UNIQUE INDEX "RepairWorkOrder_number_key" ON "RepairWorkOrder"("number");

-- CreateIndex
CREATE INDEX "DeviceIssue_deviceId_kind_idx" ON "DeviceIssue"("deviceId", "kind");

-- CreateIndex
CREATE UNIQUE INDEX "EmployeeMailbox_employeeId_key" ON "EmployeeMailbox"("employeeId");

-- CreateIndex
CREATE UNIQUE INDEX "TechnicianMistake_auditEventId_key" ON "TechnicianMistake"("auditEventId");

-- CreateIndex
CREATE INDEX "TechnicianMistake_sessionId_idx" ON "TechnicianMistake"("sessionId");


-- Second id an audited action concerns (employee added to a group, printer removed, ...)
ALTER TABLE "AuditEvent" ADD COLUMN "relatedId" TEXT;
