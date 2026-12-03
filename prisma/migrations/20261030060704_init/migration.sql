-- CreateTable
CREATE TABLE "Operator" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "username" TEXT NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "role" TEXT NOT NULL DEFAULT 'TECHNICIAN',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "Session" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "operatorId" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" DATETIME NOT NULL,
    CONSTRAINT "Session_operatorId_fkey" FOREIGN KEY ("operatorId") REFERENCES "Operator" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "Department" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL
);

-- CreateTable
CREATE TABLE "OrganizationalUnit" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "parentId" TEXT,
    CONSTRAINT "OrganizationalUnit_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "OrganizationalUnit" ("id") ON DELETE NO ACTION ON UPDATE NO ACTION
);

-- CreateTable
CREATE TABLE "SecurityGroup" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "type" TEXT NOT NULL DEFAULT 'SECURITY',
    "description" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "GroupMembership" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "employeeId" TEXT NOT NULL,
    "groupId" TEXT NOT NULL,
    CONSTRAINT "GroupMembership_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "GroupMembership_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "SecurityGroup" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "NestedGroupMembership" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "parentGroupId" TEXT NOT NULL,
    "childGroupId" TEXT NOT NULL,
    CONSTRAINT "NestedGroupMembership_parentGroupId_fkey" FOREIGN KEY ("parentGroupId") REFERENCES "SecurityGroup" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "NestedGroupMembership_childGroupId_fkey" FOREIGN KEY ("childGroupId") REFERENCES "SecurityGroup" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "Employee" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "employeeNumber" TEXT NOT NULL,
    "firstName" TEXT NOT NULL,
    "lastName" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "jobTitle" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "username" TEXT NOT NULL,
    "officeLocation" TEXT NOT NULL,
    "phoneExtension" TEXT NOT NULL,
    "employmentStatus" TEXT NOT NULL DEFAULT 'ACTIVE',
    "departmentId" TEXT,
    "managerId" TEXT,
    "organizationalUnitId" TEXT,
    "adEnabled" BOOLEAN NOT NULL DEFAULT true,
    "adLockedOut" BOOLEAN NOT NULL DEFAULT false,
    "adDistinguishedName" TEXT,
    "adPasswordLastSet" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "adPasswordNeverExpires" BOOLEAN NOT NULL DEFAULT false,
    "adAccountExpires" DATETIME,
    "adLastLogon" DATETIME,
    "adBadPasswordCount" INTEGER NOT NULL DEFAULT 0,
    "entraSynced" BOOLEAN NOT NULL DEFAULT false,
    "entraObjectId" TEXT,
    "entraEnabled" BOOLEAN NOT NULL DEFAULT true,
    "entraLastSync" DATETIME,
    "entraMfaRegistered" BOOLEAN NOT NULL DEFAULT false,
    "entraSignInBlocked" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "Employee_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "Department" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Employee_managerId_fkey" FOREIGN KEY ("managerId") REFERENCES "Employee" ("id") ON DELETE NO ACTION ON UPDATE NO ACTION,
    CONSTRAINT "Employee_organizationalUnitId_fkey" FOREIGN KEY ("organizationalUnitId") REFERENCES "OrganizationalUnit" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "Device" (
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
    "storageGB" INTEGER NOT NULL DEFAULT 256,
    "ramGB" INTEGER NOT NULL DEFAULT 16,
    "cpu" TEXT NOT NULL DEFAULT 'Intel Core i5',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "Device_organizationalUnitId_fkey" FOREIGN KEY ("organizationalUnitId") REFERENCES "OrganizationalUnit" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Device_assignedEmployeeId_fkey" FOREIGN KEY ("assignedEmployeeId") REFERENCES "Employee" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "Asset" (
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
    "assignedEmployeeId" TEXT,
    "deviceId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "Asset_assignedEmployeeId_fkey" FOREIGN KEY ("assignedEmployeeId") REFERENCES "Employee" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Asset_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "Device" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "AssetMaintenanceEvent" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "assetId" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "notes" TEXT NOT NULL,
    "performedBy" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AssetMaintenanceEvent_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "Asset" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "DeviceService" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "deviceId" TEXT NOT NULL,
    "serviceName" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'Running',
    "startType" TEXT NOT NULL DEFAULT 'Automatic',
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "DeviceService_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "Device" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "EventLogEntry" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "deviceId" TEXT NOT NULL,
    "timestamp" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "level" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "eventId" INTEGER NOT NULL,
    "message" TEXT NOT NULL,
    CONSTRAINT "EventLogEntry_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "Device" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "SoftwareInstallation" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "deviceId" TEXT NOT NULL,
    "appName" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'SUCCEEDED',
    "installedAt" DATETIME DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SoftwareInstallation_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "Device" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "GroupPolicyObject" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "settingsJson" TEXT NOT NULL DEFAULT '{}',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "GPOLink" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "gpoId" TEXT NOT NULL,
    "ouId" TEXT NOT NULL,
    CONSTRAINT "GPOLink_gpoId_fkey" FOREIGN KEY ("gpoId") REFERENCES "GroupPolicyObject" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "GPOLink_ouId_fkey" FOREIGN KEY ("ouId") REFERENCES "OrganizationalUnit" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "ConfigurationPolicy" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "description" TEXT,
    "settingsJson" TEXT NOT NULL DEFAULT '{}',
    "assignedGroup" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "Ticket" (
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

-- CreateTable
CREATE TABLE "TicketComment" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "ticketId" TEXT NOT NULL,
    "authorType" TEXT NOT NULL,
    "authorName" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "visibility" TEXT NOT NULL DEFAULT 'INTERNAL',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "TicketComment_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "Ticket" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "TicketActivity" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "ticketId" TEXT NOT NULL,
    "timestamp" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "actor" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "details" TEXT,
    CONSTRAINT "TicketActivity_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "Ticket" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "KnowledgeArticle" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "articleId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "symptoms" TEXT NOT NULL,
    "prerequisites" TEXT,
    "procedure" TEXT NOT NULL,
    "commands" TEXT,
    "expectedResults" TEXT,
    "alternatives" TEXT,
    "escalationCriteria" TEXT,
    "isDraft" BOOLEAN NOT NULL DEFAULT false,
    "lastUpdated" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "ArticleBookmark" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "operatorId" TEXT NOT NULL,
    "articleId" TEXT NOT NULL,
    CONSTRAINT "ArticleBookmark_operatorId_fkey" FOREIGN KEY ("operatorId") REFERENCES "Operator" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "ArticleBookmark_articleId_fkey" FOREIGN KEY ("articleId") REFERENCES "KnowledgeArticle" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "TicketKnowledgeLink" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "ticketId" TEXT NOT NULL,
    "articleId" TEXT NOT NULL,
    CONSTRAINT "TicketKnowledgeLink_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "Ticket" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "TicketKnowledgeLink_articleId_fkey" FOREIGN KEY ("articleId") REFERENCES "KnowledgeArticle" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "NetworkResource" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "type" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "ipAddress" TEXT NOT NULL,
    "subnet" TEXT NOT NULL,
    "vlan" INTEGER,
    "status" TEXT NOT NULL DEFAULT 'Online',
    "notes" TEXT
);

-- CreateTable
CREATE TABLE "Printer" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "ipAddress" TEXT NOT NULL,
    "location" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'Online',
    "spoolerRunning" BOOLEAN NOT NULL DEFAULT true,
    "queuedJobs" INTEGER NOT NULL DEFAULT 0,
    "driverName" TEXT NOT NULL,
    "sharedAs" TEXT,
    "consumablesStatus" TEXT NOT NULL DEFAULT 'OK'
);

-- CreateTable
CREATE TABLE "License" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "skuName" TEXT NOT NULL,
    "totalSeats" INTEGER NOT NULL,
    "assignedSeats" INTEGER NOT NULL DEFAULT 0
);

-- CreateTable
CREATE TABLE "LicenseAssignment" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "employeeId" TEXT NOT NULL,
    "licenseId" TEXT NOT NULL,
    "assignedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "LicenseAssignment_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "LicenseAssignment_licenseId_fkey" FOREIGN KEY ("licenseId") REFERENCES "License" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "SignInLog" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "employeeId" TEXT NOT NULL,
    "timestamp" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "application" TEXT NOT NULL,
    "ipAddress" TEXT NOT NULL,
    "location" TEXT NOT NULL,
    "result" TEXT NOT NULL,
    "failureReason" TEXT,
    "mfaUsed" BOOLEAN NOT NULL DEFAULT false,
    CONSTRAINT "SignInLog_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "AuditEvent" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "timestamp" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "actorId" TEXT,
    "actorName" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "targetType" TEXT NOT NULL,
    "targetId" TEXT,
    "details" TEXT,
    "success" BOOLEAN NOT NULL DEFAULT true,
    CONSTRAINT "AuditEvent_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "Operator" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "TrainingScenario" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "title" TEXT NOT NULL,
    "mode" TEXT NOT NULL DEFAULT 'GUIDED',
    "description" TEXT NOT NULL,
    "difficulty" INTEGER NOT NULL DEFAULT 1,
    "relatedTicketId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateIndex
CREATE UNIQUE INDEX "Operator_username_key" ON "Operator"("username");

-- CreateIndex
CREATE UNIQUE INDEX "Department_name_key" ON "Department"("name");

-- CreateIndex
CREATE UNIQUE INDEX "OrganizationalUnit_path_key" ON "OrganizationalUnit"("path");

-- CreateIndex
CREATE UNIQUE INDEX "SecurityGroup_name_key" ON "SecurityGroup"("name");

-- CreateIndex
CREATE UNIQUE INDEX "GroupMembership_employeeId_groupId_key" ON "GroupMembership"("employeeId", "groupId");

-- CreateIndex
CREATE UNIQUE INDEX "NestedGroupMembership_parentGroupId_childGroupId_key" ON "NestedGroupMembership"("parentGroupId", "childGroupId");

-- CreateIndex
CREATE UNIQUE INDEX "Employee_employeeNumber_key" ON "Employee"("employeeNumber");

-- CreateIndex
CREATE UNIQUE INDEX "Employee_email_key" ON "Employee"("email");

-- CreateIndex
CREATE UNIQUE INDEX "Employee_username_key" ON "Employee"("username");

-- CreateIndex
CREATE UNIQUE INDEX "Employee_entraObjectId_key" ON "Employee"("entraObjectId");

-- CreateIndex
CREATE UNIQUE INDEX "Device_hostname_key" ON "Device"("hostname");

-- CreateIndex
CREATE UNIQUE INDEX "Asset_assetTag_key" ON "Asset"("assetTag");

-- CreateIndex
CREATE UNIQUE INDEX "Asset_serialNumber_key" ON "Asset"("serialNumber");

-- CreateIndex
CREATE UNIQUE INDEX "Asset_deviceId_key" ON "Asset"("deviceId");

-- CreateIndex
CREATE UNIQUE INDEX "DeviceService_deviceId_serviceName_key" ON "DeviceService"("deviceId", "serviceName");

-- CreateIndex
CREATE UNIQUE INDEX "GroupPolicyObject_name_key" ON "GroupPolicyObject"("name");

-- CreateIndex
CREATE UNIQUE INDEX "GPOLink_gpoId_ouId_key" ON "GPOLink"("gpoId", "ouId");

-- CreateIndex
CREATE UNIQUE INDEX "ConfigurationPolicy_name_key" ON "ConfigurationPolicy"("name");

-- CreateIndex
CREATE UNIQUE INDEX "Ticket_number_key" ON "Ticket"("number");

-- CreateIndex
CREATE UNIQUE INDEX "KnowledgeArticle_articleId_key" ON "KnowledgeArticle"("articleId");

-- CreateIndex
CREATE UNIQUE INDEX "ArticleBookmark_operatorId_articleId_key" ON "ArticleBookmark"("operatorId", "articleId");

-- CreateIndex
CREATE UNIQUE INDEX "TicketKnowledgeLink_ticketId_articleId_key" ON "TicketKnowledgeLink"("ticketId", "articleId");

-- CreateIndex
CREATE UNIQUE INDEX "NetworkResource_name_key" ON "NetworkResource"("name");

-- CreateIndex
CREATE UNIQUE INDEX "Printer_name_key" ON "Printer"("name");

-- CreateIndex
CREATE UNIQUE INDEX "License_skuName_key" ON "License"("skuName");

-- CreateIndex
CREATE UNIQUE INDEX "LicenseAssignment_employeeId_licenseId_key" ON "LicenseAssignment"("employeeId", "licenseId");
