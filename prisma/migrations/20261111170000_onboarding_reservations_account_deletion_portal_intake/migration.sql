-- Additive only: no table rebuilds, no data rewritten.

-- Onboarding computer reservations
ALTER TABLE "Asset" ADD COLUMN "reservationToken" TEXT;
ALTER TABLE "Asset" ADD COLUMN "reservedById" TEXT;
ALTER TABLE "Asset" ADD COLUMN "reservedByName" TEXT;
ALTER TABLE "Asset" ADD COLUMN "reservedAt" DATETIME;
ALTER TABLE "Asset" ADD COLUMN "reservationExpiresAt" DATETIME;
ALTER TABLE "Asset" ADD COLUMN "reservedHostname" TEXT;
CREATE UNIQUE INDEX "Asset_reservationToken_key" ON "Asset"("reservationToken");

-- Account lifecycle: disable / permanent deletion
ALTER TABLE "Operator" ADD COLUMN "disabledAt" DATETIME;
ALTER TABLE "Operator" ADD COLUMN "disabledAdAccount" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Employee" ADD COLUMN "deletedAt" DATETIME;
ALTER TABLE "Employee" ADD COLUMN "deletedUsername" TEXT;
ALTER TABLE "Employee" ADD COLUMN "deletedEmail" TEXT;

-- Resolution attribution and portal intake
ALTER TABLE "Ticket" ADD COLUMN "resolvedByType" TEXT;
ALTER TABLE "Ticket" ADD COLUMN "resolvedByName" TEXT;
ALTER TABLE "Ticket" ADD COLUMN "resolvedByOperatorId" TEXT;
ALTER TABLE "Ticket" ADD COLUMN "correctiveActionByName" TEXT;
ALTER TABLE "Ticket" ADD COLUMN "correctiveActionById" TEXT;
ALTER TABLE "Ticket" ADD COLUMN "resolutionNotesBy" TEXT;
ALTER TABLE "Ticket" ADD COLUMN "intakeMatch" TEXT;
ALTER TABLE "Ticket" ADD COLUMN "linkedTicketId" TEXT;
ALTER TABLE "Ticket" ADD COLUMN "autoResolveSuspended" BOOLEAN NOT NULL DEFAULT false;
