-- CreateTable
CREATE TABLE "OrganizationSettings" (
    "id" TEXT NOT NULL PRIMARY KEY DEFAULT 'org',
    "name" TEXT NOT NULL,
    "shortName" TEXT NOT NULL,
    "emailDomain" TEXT NOT NULL,
    "adDomain" TEXT NOT NULL,
    "hostnamePrefix" TEXT NOT NULL,
    "serviceDeskName" TEXT NOT NULL,
    "portalName" TEXT NOT NULL,
    "formerJson" TEXT NOT NULL DEFAULT '[]',
    "revision" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "OrganizationMigration" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "startedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" DATETIME,
    "status" TEXT NOT NULL,
    "fromJson" TEXT NOT NULL,
    "toJson" TEXT NOT NULL,
    "countsJson" TEXT NOT NULL,
    "backupPath" TEXT NOT NULL,
    "backupSha256" TEXT NOT NULL,
    "ranBy" TEXT NOT NULL
);

