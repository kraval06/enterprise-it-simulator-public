-- CreateTable
CREATE TABLE "TrainingAttempt" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "scenarioId" TEXT NOT NULL,
    "operatorId" TEXT NOT NULL,
    "ticketId" TEXT,
    "startedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" DATETIME,
    "score" INTEGER,
    "passed" BOOLEAN,
    "rubricNotes" TEXT,
    CONSTRAINT "TrainingAttempt_scenarioId_fkey" FOREIGN KEY ("scenarioId") REFERENCES "TrainingScenario" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "TrainingAttempt_operatorId_fkey" FOREIGN KEY ("operatorId") REFERENCES "Operator" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
