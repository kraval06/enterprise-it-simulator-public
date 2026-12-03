-- AlterTable
ALTER TABLE "SoftwareInstallation" ADD COLUMN "errorMessage" TEXT;

-- AlterTable
ALTER TABLE "TicketGeneratorState" ADD COLUMN "workloadConfigJson" TEXT;

-- CreateTable
CREATE TABLE "SoftwareCatalogApp" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "publisher" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "availableInIntune" BOOLEAN NOT NULL DEFAULT true,
    "requiredLicenseSku" TEXT,
    "requiredGroupName" TEXT
);

-- CreateTable
CREATE TABLE "FileShare" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "server" TEXT NOT NULL,
    "uncPath" TEXT NOT NULL,
    "description" TEXT NOT NULL
);

-- CreateTable
CREATE TABLE "SharePermission" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "shareId" TEXT NOT NULL,
    "groupId" TEXT NOT NULL,
    "access" TEXT NOT NULL,
    CONSTRAINT "SharePermission_shareId_fkey" FOREIGN KEY ("shareId") REFERENCES "FileShare" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "SharePermission_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "SecurityGroup" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "NtfsPermission" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "shareId" TEXT NOT NULL,
    "groupId" TEXT NOT NULL,
    "access" TEXT NOT NULL,
    "type" TEXT NOT NULL DEFAULT 'ALLOW',
    CONSTRAINT "NtfsPermission_shareId_fkey" FOREIGN KEY ("shareId") REFERENCES "FileShare" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "NtfsPermission_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "SecurityGroup" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "HintReveal" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "ticketId" TEXT NOT NULL,
    "sessionId" TEXT,
    "level" INTEGER NOT NULL,
    "operatorName" TEXT NOT NULL,
    "revealedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "HintReveal_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "Ticket" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "HintReveal_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "SimulationSession" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "ResolutionAttempt" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "ticketId" TEXT NOT NULL,
    "sessionId" TEXT,
    "success" BOOLEAN NOT NULL,
    "automatic" BOOLEAN NOT NULL,
    "reason" TEXT NOT NULL,
    "actorName" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ResolutionAttempt_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "Ticket" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "ResolutionAttempt_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "SimulationSession" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_SimulationSession" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "code" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "difficulty" TEXT NOT NULL DEFAULT 'EASY',
    "seed" INTEGER NOT NULL DEFAULT 0,
    "generatedCount" INTEGER NOT NULL DEFAULT 0,
    "nextArrivalAt" DATETIME,
    "pausedAt" DATETIME,
    "pausedMs" INTEGER NOT NULL DEFAULT 0,
    "startedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endedAt" DATETIME,
    "startedById" TEXT,
    "startedByName" TEXT NOT NULL,
    "ticketCount" INTEGER NOT NULL DEFAULT 0,
    "summaryJson" TEXT
);
INSERT INTO "new_SimulationSession" ("code", "endedAt", "id", "startedAt", "startedByName", "ticketCount") SELECT "code", "endedAt", "id", "startedAt", "startedByName", "ticketCount" FROM "SimulationSession";
DROP TABLE "SimulationSession";
ALTER TABLE "new_SimulationSession" RENAME TO "SimulationSession";
CREATE UNIQUE INDEX "SimulationSession_code_key" ON "SimulationSession"("code");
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
    CONSTRAINT "Ticket_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "SimulationSession" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_Ticket" ("affectedAssetId", "affectedDeviceId", "assignedTechnicianId", "assignmentGroup", "category", "closedAt", "createdAt", "description", "id", "impact", "location", "number", "priority", "requestingEmployeeId", "resolutionCheck", "resolutionNotes", "resolutionVerified", "resolvedAt", "shortDescription", "slaDeadline", "source", "status", "subcategory", "type", "updatedAt", "urgency") SELECT "affectedAssetId", "affectedDeviceId", "assignedTechnicianId", "assignmentGroup", "category", "closedAt", "createdAt", "description", "id", "impact", "location", "number", "priority", "requestingEmployeeId", "resolutionCheck", "resolutionNotes", "resolutionVerified", "resolvedAt", "shortDescription", "slaDeadline", "source", "status", "subcategory", "type", "updatedAt", "urgency" FROM "Ticket";
DROP TABLE "Ticket";
ALTER TABLE "new_Ticket" RENAME TO "Ticket";
CREATE UNIQUE INDEX "Ticket_number_key" ON "Ticket"("number");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

-- CreateIndex
CREATE UNIQUE INDEX "SoftwareCatalogApp_name_key" ON "SoftwareCatalogApp"("name");

-- CreateIndex
CREATE UNIQUE INDEX "FileShare_name_key" ON "FileShare"("name");

-- CreateIndex
CREATE UNIQUE INDEX "FileShare_uncPath_key" ON "FileShare"("uncPath");

-- CreateIndex
CREATE UNIQUE INDEX "SharePermission_shareId_groupId_key" ON "SharePermission"("shareId", "groupId");

-- CreateIndex
CREATE UNIQUE INDEX "NtfsPermission_shareId_groupId_type_key" ON "NtfsPermission"("shareId", "groupId", "type");

-- CreateIndex
CREATE UNIQUE INDEX "HintReveal_ticketId_level_key" ON "HintReveal"("ticketId", "level");

-- Sessions that had already ended before the lifecycle existed are ENDED, not ACTIVE.
UPDATE "SimulationSession" SET "status" = 'ENDED' WHERE "endedAt" IS NOT NULL;
