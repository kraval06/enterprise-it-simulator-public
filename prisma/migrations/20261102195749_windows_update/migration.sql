-- AlterTable
ALTER TABLE "Device" ADD COLUMN "updatesPausedUntil" DATETIME;

-- CreateTable
CREATE TABLE "DeviceUpdate" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "deviceId" TEXT NOT NULL,
    "kb" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "errorCode" TEXT,
    "detectedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "installedAt" DATETIME,
    CONSTRAINT "DeviceUpdate_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "Device" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "DeviceUpdate_deviceId_kb_key" ON "DeviceUpdate"("deviceId", "kb");
