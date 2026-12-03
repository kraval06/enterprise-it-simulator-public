-- CreateTable
CREATE TABLE "SimulationSession" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "code" TEXT NOT NULL,
    "startedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endedAt" DATETIME,
    "startedByName" TEXT NOT NULL,
    "ticketCount" INTEGER NOT NULL DEFAULT 0
);

-- CreateIndex
CREATE UNIQUE INDEX "SimulationSession_code_key" ON "SimulationSession"("code");
