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
    "employeeId" TEXT,
    "mustChangePassword" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "staffEmployeeId" TEXT,
    "deletedAt" DATETIME,
    "deletedUsername" TEXT,
    CONSTRAINT "Operator_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "Operator_staffEmployeeId_fkey" FOREIGN KEY ("staffEmployeeId") REFERENCES "Employee" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_Operator" ("createdAt", "displayName", "employeeId", "id", "isSystem", "mustChangePassword", "passwordHash", "role", "username") SELECT "createdAt", "displayName", "employeeId", "id", "isSystem", "mustChangePassword", "passwordHash", "role", "username" FROM "Operator";
DROP TABLE "Operator";
ALTER TABLE "new_Operator" RENAME TO "Operator";
CREATE UNIQUE INDEX "Operator_username_key" ON "Operator"("username");
CREATE UNIQUE INDEX "Operator_employeeId_key" ON "Operator"("employeeId");
CREATE UNIQUE INDEX "Operator_staffEmployeeId_key" ON "Operator"("staffEmployeeId");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;
