-- CreateTable
CREATE TABLE "TicketGeneratorState" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "minIntervalSeconds" INTEGER NOT NULL DEFAULT 180,
    "maxIntervalSeconds" INTEGER NOT NULL DEFAULT 420,
    "lastGeneratedAt" DATETIME,
    "totalGenerated" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" DATETIME NOT NULL
);

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_Operator" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "username" TEXT NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "role" TEXT NOT NULL DEFAULT 'TECHNICIAN',
    "isSystem" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
INSERT INTO "new_Operator" ("createdAt", "displayName", "id", "passwordHash", "role", "username") SELECT "createdAt", "displayName", "id", "passwordHash", "role", "username" FROM "Operator";
DROP TABLE "Operator";
ALTER TABLE "new_Operator" RENAME TO "Operator";
CREATE UNIQUE INDEX "Operator_username_key" ON "Operator"("username");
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
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    "resolvedAt" DATETIME,
    "closedAt" DATETIME,
    CONSTRAINT "Ticket_assignedTechnicianId_fkey" FOREIGN KEY ("assignedTechnicianId") REFERENCES "Operator" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Ticket_requestingEmployeeId_fkey" FOREIGN KEY ("requestingEmployeeId") REFERENCES "Employee" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "Ticket_affectedDeviceId_fkey" FOREIGN KEY ("affectedDeviceId") REFERENCES "Device" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Ticket_affectedAssetId_fkey" FOREIGN KEY ("affectedAssetId") REFERENCES "Asset" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_Ticket" ("affectedAssetId", "affectedDeviceId", "assignedTechnicianId", "assignmentGroup", "category", "closedAt", "createdAt", "description", "id", "impact", "location", "number", "priority", "requestingEmployeeId", "resolutionCheck", "resolutionNotes", "resolutionVerified", "resolvedAt", "shortDescription", "slaDeadline", "status", "subcategory", "type", "updatedAt", "urgency") SELECT "affectedAssetId", "affectedDeviceId", "assignedTechnicianId", "assignmentGroup", "category", "closedAt", "createdAt", "description", "id", "impact", "location", "number", "priority", "requestingEmployeeId", "resolutionCheck", "resolutionNotes", "resolutionVerified", "resolvedAt", "shortDescription", "slaDeadline", "status", "subcategory", "type", "updatedAt", "urgency" FROM "Ticket";
DROP TABLE "Ticket";
ALTER TABLE "new_Ticket" RENAME TO "Ticket";
CREATE UNIQUE INDEX "Ticket_number_key" ON "Ticket"("number");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;
