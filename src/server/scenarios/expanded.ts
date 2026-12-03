import { issueScenario, scenario } from "@/server/scenarios/factory";
import { ensureMailbox } from "@/server/services/deviceIssueService";
import { ensureDeviceSettings } from "@/server/services/deviceSettingsService";
import { ensureDrivers } from "@/server/services/driverService";
import { refreshConnectivity } from "@/server/services/connectivityService";
import { catalogDevice, catalogVersion } from "@/lib/driverCatalog";
import { REGISTRY_PROXY_PATH } from "@/lib/deviceIssues";
import { stopService } from "@/server/scenarios/helpers";
import { syncAssignedSeats } from "@/server/services/licenseInventory";
import type { ScenarioContext, ScenarioDefinition, Tx } from "@/server/scenarios/types";
import type { Employee } from "@prisma/client";
import { ouPath } from "@/lib/org";

const DAY = 86_400_000;

async function deptGroup(tx: Tx, employee: Employee) {
  const memberships = await tx.groupMembership.findMany({ where: { employeeId: employee.id, group: { name: { startsWith: "Dept-" } } }, include: { group: true } });
  return memberships[0] ?? null;
}

async function dropMembership(ctx: ScenarioContext, employeeId: string, groupName: string) {
  const group = await ctx.tx.securityGroup.findUnique({ where: { name: groupName } });
  if (!group) return null;
  await ctx.tx.groupMembership.deleteMany({ where: { employeeId, groupId: group.id } });
  return group;
}

async function driverRow(ctx: ScenarioContext, deviceId: string, match: (d: { deviceClass: string; instanceId: string }) => boolean) {
  await ensureDrivers(deviceId, ctx.tx);
  const rows = await ctx.tx.deviceDriver.findMany({ where: { deviceId, installed: true, enabled: true } });
  return rows.find(match) ?? null;
}

const isAdapter = (adapter: "wifiEnabled" | "ethernetEnabled") => (d: { instanceId: string }) => catalogDevice(d.instanceId)?.adapter === adapter;

async function pnpEvent(ctx: ScenarioContext, deviceId: string, instanceId: string, name: string, eventId: number, message: string) {
  await ctx.tx.eventLogEntry.create({ data: { deviceId, timestamp: new Date(ctx.now.getTime() - 35 * 60_000), level: "Error", source: "Microsoft-Windows-Kernel-PnP", eventId, message: `Device ${instanceId} ${name}: ${message}` } });
}

/** A printer on this computer's list that isn't already in trouble. */
async function healthyPrinter(ctx: ScenarioContext, where: Record<string, unknown> = {}) {
  const printers = await ctx.tx.printer.findMany({ where: { status: "Online", spoolerRunning: true, queuedJobs: 0, consumablesStatus: "OK", ...where }, orderBy: { name: "asc" } });
  const free = printers.filter((p) => !ctx.busy.has(p.id));
  return free.length ? ctx.rng.pick(free) : null;
}

const IDENTITY: ScenarioDefinition[] = [
  scenario({
    on: "employee", id: "ad_password_expired", title: "AD password expired", category: "Account Management", subcategory: "Password", tier: "BASIC", symptom: "signin_fails",
    consoles: ["Active Directory Users and Computers"], rootCause: "{name}'s AD password passed the domain's maximum age, so sign-in now demands a change they can't complete off-site.",
    paths: ["ADUC: reset the password", "Reset through the Entra admin center's linked account"],
    short: "Can't sign in — it says I have to change something first", description: "{name} ({username}) can't get into their computer this morning. The sign-in screen shows a message about their password and won't let them continue.",
    voice: ["It says I have to change my password but then it just errors out. I can't get in at all.", "I haven't changed anything and now I can't sign in."],
    guide: { direction: "It's sign-in related but nothing looks locked. Check the account's password state, not just its enabled and locked flags.", tool: "aduc", diagnosis: ["Open {name} in ADUC. The account isn't locked or disabled, but the password status shows expired.", "Get-ADUser {username} reports PasswordExpired."], fix: ["In ADUC select {name} and click Reset Password. Give them the temporary password."], powershell: ["Get-ADUser {username}"], verify: ["The account status no longer shows the password as expired."] },
    view: { now: "my computer keeps saying my password has expired and won't let me in", fixedLine: "That worked, I can sign in with the new password.", retryAction: "tried signing in again", error: "Your password has expired and must be changed.", app: null },
    async fault(ctx, e) {
      await ctx.tx.employee.update({ where: { id: e.id }, data: { adPasswordLastSet: new Date(ctx.now.getTime() - 400 * DAY), adPasswordNeverExpires: false } });
      return { check: `password_not_expired:${e.id}` };
    },
  }),
  scenario({
    on: "employee", id: "ad_wrong_ou", title: "User in the wrong OU", category: "Account Management", subcategory: "Organizational Unit", tier: "INTERMEDIATE", symptom: "drive_missing",
    consoles: ["Active Directory Users and Computers"], rootCause: "{name}'s AD account was moved to {wrongOu}, so their department's policies and drive mappings no longer apply.",
    paths: ["ADUC: move the user back to {rightOu}"], where: { organizationalUnit: { isNot: null } },
    short: "My department drives and settings disappeared", description: "{name} ({username}) says that after signing in today, the drives and desktop settings their team normally has are gone. Colleagues nearby are fine.",
    voice: ["Everything my team has is just gone from my computer. Everyone around me still has theirs.", "My shared drives vanished overnight, and my desktop looks different."],
    guide: { direction: "Only this user is affected and it isn't one computer. What decides which policies a user gets?", tool: "aduc", affected: [{ label: "Should be in", value: "{rightOu}" }], diagnosis: ["Compare {name}'s OU in ADUC with their department. They're in {wrongOu}.", "Run gpresult on their computer to see which policies are applied."], fix: ["In ADUC select {name}, click Move and choose {rightOu}."], verify: ["ADUC shows {name} in {rightOu}."] },
    view: { now: "my team's drives and desktop settings still aren't there", fixedLine: "Everything's back after signing in again, thanks.", retryAction: "signed out and back in", app: null },
    async fault(ctx, e) {
      const right = await ctx.tx.organizationalUnit.findUnique({ where: { id: e.organizationalUnitId! } });
      const dept = await ctx.tx.department.findUnique({ where: { id: e.departmentId ?? "" } });
      if (!right || !dept) return null;
      const others = await ctx.tx.organizationalUnit.findMany({ where: { id: { not: right.id }, path: { in: [ouPath("Procurement"), ouPath("Legal and Compliance"), ouPath("Customer Service")] } }, orderBy: { path: "asc" } });
      if (!others.length) return null;
      const wrong = ctx.rng.pick(others);
      await ctx.tx.employee.update({ where: { id: e.id }, data: { organizationalUnitId: wrong.id } });
      return { check: `employee_in_ou:${e.id}:${right.id}`, data: { wrongOu: wrong.path, rightOu: right.path } };
    },
  }),
  scenario({
    on: "employee", id: "dept_group_missing", title: "Department group membership missing", category: "Account Management", subcategory: "Group Membership", tier: "BASIC", symptom: "drive_missing",
    consoles: ["Active Directory Users and Computers"], rootCause: "{name} was dropped from {group}, the group that grants their department's resources.",
    paths: ["ADUC or Get-ADGroup/Add-ADGroupMember: add the user back to {group}"], where: { groupMemberships: { some: { group: { name: { startsWith: "Dept-" } } } } },
    short: "I lost access to my team's stuff", description: "{name} ({username}) can no longer see their department's resources. Nothing changed on their computer and teammates aren't affected.",
    voice: ["I can't get into anything my team uses, but everyone else can.", "It says I don't have permission for things I used yesterday."],
    guide: { direction: "Permissions, only for this person. What grants department access?", tool: "aduc", affected: [{ label: "Group", value: "{group}" }], diagnosis: ["Compare {name}'s Member Of list with a teammate's. {group} is missing."], fix: ["Add {name} to {group} in ADUC."], powershell: ["Add-ADGroupMember -Identity \"{group}\" -Members {username}"], verify: ["{name} is listed under {group}."] },
    view: { now: "it still tells me I don't have permission", fixedLine: "I can get back into my team's things now.", retryAction: "tried opening it again", error: "You don't have permission to access this resource.", app: null },
    async fault(ctx, e) {
      const m = await deptGroup(ctx.tx, e);
      if (!m) return null;
      await ctx.tx.groupMembership.delete({ where: { id: m.id } });
      return { check: `group_member:${e.id}:${m.groupId}`, data: { group: m.group.name } };
    },
  }),
  scenario({
    on: "employee", id: "vpn_group_missing", title: "VPN access group missing", category: "Network", subcategory: "VPN", tier: "BASIC", symptom: "vpn_fails",
    consoles: ["Active Directory Users and Computers"], rootCause: "{name} isn't in VPN-Users, so the gateway refuses their sign-in after authentication.",
    paths: ["ADUC or Add-ADGroupMember: add the user to VPN-Users"],
    short: "VPN won't let me on from home", description: "{name} ({username}) reports the VPN client connects, asks for their sign-in, then refuses. They need it to work remotely this week.",
    voice: ["The VPN takes my password then says I'm not allowed. It worked before.", "I need to work from home tomorrow and the VPN keeps kicking me off."],
    guide: { direction: "The gateway is reachable and the password is accepted, so this is authorization.", tool: "aduc", diagnosis: ["Check {name}'s Member Of list. VPN-Users is missing.", "Other users connect fine, so the gateway itself is healthy."], fix: ["Add {name} to VPN-Users."], powershell: ["Add-ADGroupMember -Identity \"VPN-Users\" -Members {username}"], verify: ["{name} is listed in VPN-Users."] },
    view: { now: "the VPN still says I'm not authorized", fixedLine: "VPN connected, thank you.", retryAction: "tried connecting again", error: "Your account isn't authorized to use this VPN.", app: "VPN client" },
    async fault(ctx, e) {
      let group = await dropMembership(ctx, e.id, "VPN-Users");
      if (!group) group = await ctx.tx.securityGroup.findUnique({ where: { name: "VPN-FieldTechs" } });
      if (!group) return null;
      return { check: `group_member:${e.id}:${group.id}`, data: { group: group.name } };
    },
  }),
  scenario({
    on: "employee", id: "mfa_new_phone", title: "MFA method lost with old phone", category: "Account Management", subcategory: "MFA", tier: "BASIC", symptom: "signin_fails",
    consoles: ["Microsoft Entra Admin Center"], rootCause: "{name}'s only MFA method was on an old phone, so their registration has been cleared and needs setting up again.",
    paths: ["Entra: user > Authentication methods: re-register MFA"], where: { entraMfaRegistered: true },
    short: "Got a new phone and now I can't sign in to anything", description: "{name} ({username}) replaced their phone over the weekend and can't complete sign-in to Microsoft 365. Their password is correct.",
    voice: ["I got a new phone and now it keeps asking me to approve on the old one.", "I traded in my phone. How do I get past the approve-sign-in screen?"],
    guide: { direction: "The password works but the second step can't complete. Look at their authentication methods.", tool: "entra", diagnosis: ["Open {name} in Entra ID. Authentication shows no MFA method registered."], fix: ["In Entra ID, open {name} and use Register MFA."], verify: ["Entra shows MFA as registered."] },
    view: { now: "it still wants approval on a phone I don't have", fixedLine: "I've set it up on the new phone and I'm in.", retryAction: "tried signing in again", app: "Microsoft 365" },
    async fault(ctx, e) {
      await ctx.tx.employee.update({ where: { id: e.id }, data: { entraMfaRegistered: false } });
      return { check: `mfa_registered:${e.id}` };
    },
  }),
  scenario({
    on: "employee", id: "entra_sync_stale", title: "Entra Connect sync stale for one user", category: "Account Management", subcategory: "Entra Sync", tier: "INTERMEDIATE",
    consoles: ["Microsoft Entra Admin Center", "Active Directory Users and Computers"], rootCause: "{name}'s last change never reached Entra ID: their object is flagged as out of sync.",
    paths: ["ADUC or Entra: run a manual sync for the user"],
    short: "My new title and details are wrong in Outlook", description: "{name} ({username}) had their details updated in HR last week. The company directory shows it, but Outlook and Teams still show the old information.",
    voice: ["The address book still has my old details and it's been a week.", "HR says they updated me, but Teams doesn't agree."],
    guide: { direction: "On-premises and cloud disagree. Compare them.", tool: "entra", diagnosis: ["Open {name} in Entra ID. The last sync time is old and the sync state shows out of sync."], fix: ["Run a manual Entra sync for {name}."], verify: ["The sync state shows In sync with a current time."] },
    view: { now: "Outlook still shows my old details", fixedLine: "My details look right in Outlook now.", retryAction: "checked the address book again", app: "Outlook" },
    async fault(ctx, e) {
      await ctx.tx.employee.update({ where: { id: e.id }, data: { entraSynced: false, entraLastSync: new Date(ctx.now.getTime() - 9 * DAY) } });
      return { check: `entra_synced:${e.id}` };
    },
  }),
  scenario({
    on: "employee", id: "entra_cloud_disabled", title: "Cloud account disabled, AD enabled", category: "Account Management", subcategory: "Entra Sync", tier: "INTERMEDIATE", symptom: "outlook_prompts",
    consoles: ["Microsoft Entra Admin Center"], rootCause: "AD says {name} is enabled but their Entra object is disabled from an old sync, so only cloud apps fail.",
    paths: ["Run a manual Entra sync so the cloud account matches AD"],
    short: "Outlook keeps asking me to sign in", description: "{name} ({username}) can sign in to Windows and open network drives, but Outlook and Teams keep prompting, then say the account is unavailable.",
    voice: ["Outlook keeps asking me to sign in.", "My computer is fine, but email and Teams won't accept my password."],
    guide: { direction: "Windows sign-in works and cloud sign-in doesn't. Compare AD and Entra for this user.", tool: "entra", diagnosis: ["ADUC shows {name} enabled. Entra ID shows Account enabled: No."], fix: ["Run a manual Entra sync for {name}."], verify: ["Entra shows the account enabled and in sync."] },
    view: { now: "Outlook and Teams still say my account is disabled", fixedLine: "Outlook signed in and mail is coming through.", retryAction: "tried signing in to Outlook again", error: "Your account has been disabled. Contact your administrator.", app: "Outlook" },
    async fault(ctx, e) {
      await ctx.tx.employee.update({ where: { id: e.id }, data: { entraEnabled: false } });
      return { check: `entra_synced:${e.id}` };
    },
  }),
  scenario({
    on: "employee", id: "license_missing_m365", title: "Microsoft 365 license removed", category: "Software & Licensing", subcategory: "License", tier: "BASIC", symptom: "office_unlicensed",
    consoles: ["Microsoft Entra Admin Center"], rootCause: "{name} no longer has a {sku} license, so Office drops to read-only.",
    paths: ["Entra: Licenses: assign {sku} to the user"], where: { licenseAssignments: { some: { license: { skuName: { in: ["Microsoft 365 E3", "Microsoft 365 F3 (Frontline)"] } } } } },
    short: "Word says I can't edit my documents", description: "{name} ({username}) reports Office apps open but show a red banner and block editing. It started today.",
    voice: ["Word opens, but there's a red bar and I can't type anything.", "Excel suddenly says unlicensed product."],
    guide: { direction: "Could be this computer or this person. Do their other devices behave the same? Check what they've been assigned.", tool: "entra", affected: [{ label: "License", value: "{sku}" }], diagnosis: ["In Entra, {name}'s Licenses tab has no {sku}."], fix: ["Assign {sku} to {name}."], verify: ["The license shows as assigned."] },
    view: { now: "Office still says unlicensed product", fixedLine: "Office is back to normal and I can edit.", retryAction: "reopened Word", error: "UNLICENSED PRODUCT: Most features of Word have been disabled.", app: "Word" },
    async fault(ctx, e) {
      const a = await ctx.tx.licenseAssignment.findFirst({ where: { employeeId: e.id, license: { skuName: { in: ["Microsoft 365 E3", "Microsoft 365 F3 (Frontline)"] } } }, include: { license: true } });
      if (!a) return null;
      await ctx.tx.licenseAssignment.delete({ where: { id: a.id } });
      await syncAssignedSeats(a.licenseId, ctx.tx);
      return { check: `license_assigned:${e.id}:${a.licenseId}`, data: { sku: a.license.skuName } };
    },
  }),
  scenario({
    on: "employee", id: "enterprise_app_unassigned", title: "Enterprise app access request", category: "Account Management", subcategory: "Application Access", tier: "BASIC", type: "REQ",
    consoles: ["Microsoft Entra Admin Center"], rootCause: "{name} isn't assigned to {app}, which requires assignment.",
    paths: ["Entra: Enterprise applications > {app} > assign the user"],
    short: "Need access to {app}", description: "{name} ({username}) needs {app} for their role. Their manager has approved it. They currently get an error when opening it.",
    voice: ["My manager approved {app}, but it says I'm not assigned.", "Can you set me up on {app}? It says I don't have access."],
    guide: { direction: "A cloud application that requires assignment.", tool: "entra", affected: [{ label: "Application", value: "{app}" }], diagnosis: ["In Enterprise applications open {app}. {name} isn't among the assigned users or groups."], fix: ["Assign {name} to {app}."], verify: ["{name} shows on {app}'s assignments."] },
    view: { now: "{app} still says I'm not assigned", fixedLine: "{app} opens for me now.", retryAction: "tried opening {app}", error: "AADSTS50105: Your administrator has not assigned you to this application.", app: "{app}" },
    async fault(ctx, e) {
      const { appAccess } = await import("@/server/services/entraAccessService");
      const apps = await ctx.tx.enterpriseApp.findMany({ where: { assignmentRequired: true, enabled: true, name: { not: "Microsoft 365" } }, orderBy: { name: "asc" } });
      for (const app of ctx.rng.shuffle(apps)) {
        if (!(await appAccess(app.id, e.id, ctx.tx)).allowed) return { check: `app_access:${e.id}:${app.id}`, data: { app: app.name, appPortalId: app.id } };
      }
      return null;
    },
  }),
  scenario({
    on: "employee", id: "entra_role_request", title: "Entra directory role request", category: "Account Management", subcategory: "Directory Roles", tier: "INTERMEDIATE", type: "REQ",
    // Only people with no directory roles: picking someone who has one would reject the scenario.
    where: { entraRoles: { none: {} } },
    consoles: ["Microsoft Entra Admin Center"], rootCause: "{name} needs the Reports Reader directory role for an approved audit, and doesn't have it.",
    paths: ["Entra: user > Roles: assign Reports Reader (least privilege, nothing higher)"],
    short: "Access to sign-in reports for the audit", description: "{name} ({username}) needs to read Microsoft 365 usage and sign-in reports for an internal audit. Approved by Compliance. Read-only is all they need.",
    voice: ["Compliance approved me to see the usage reports for the audit. Read-only is fine.", "I need to pull sign-in reports. Can you give me whatever's the minimum?"],
    guide: { direction: "A role request: choose the least-privileged role that does the job.", tool: "entra", diagnosis: ["{name} has no directory roles today. Reports Reader covers reading reports and nothing else."], fix: ["Assign Reports Reader to {name}."], verify: ["Reports Reader appears on {name}'s roles."] },
    view: { now: "the reports page still says I don't have permission", fixedLine: "I can see the reports now, thanks.", retryAction: "opened the reports page", app: "Microsoft 365 admin reports" },
    async fault(ctx, e) {
      if (await ctx.tx.entraRoleAssignment.findFirst({ where: { employeeId: e.id } })) return null;
      return { check: `entra_role:${e.id}:Reports Reader` };
    },
  }),
  scenario({
    on: "employee", id: "password_never_expires_audit", title: "Password set never to expire (audit finding)", category: "Security", subcategory: "Audit Finding", tier: "BASIC", type: "REQ",
    consoles: ["Active Directory Users and Computers"], rootCause: "A standard user's password is exempt from expiry, against policy.",
    paths: ["ADUC: clear Password never expires for the user"],
    short: "Audit flagged my account's password setting", description: "Internal Audit flagged {name} ({username}): the account's password doesn't follow the expiry policy. {first} forwarded the finding and asked IT to fix it.",
    voice: ["Audit sent me this and I've no idea what it means. Can you sort it out?"],
    guide: { direction: "It's an account option. Find it for this user.", tool: "aduc", diagnosis: ["In ADUC, {name}'s account shows Password never expires."], fix: ["Clear the Password never expires option for {name}."], verify: ["ADUC shows the password following the domain policy."] },
    view: { now: "audit says it's still flagged", fixedLine: "Audit has cleared it, thanks.", retryAction: "checked with audit again", app: null },
    async fault(ctx, e) {
      await ctx.tx.employee.update({ where: { id: e.id }, data: { adPasswordNeverExpires: true } });
      return { check: `password_policy_enforced:${e.id}` };
    },
  }),
];

const M365: ScenarioDefinition[] = [
  issueScenario({ id: "outlook_profile_corrupt", title: "Outlook profile corrupt", category: "Microsoft 365", subcategory: "Outlook", tier: "INTERMEDIATE", symptom: "outlook_broken", issue: "OUTLOOK_PROFILE", rootCause: "{host}'s Outlook profile refers to a data file that no longer loads.", direction: "Webmail works and only this computer fails, so it's local to Outlook on {host}.", short: "Outlook won't open", description: "{name} says Outlook fails at startup on {host} with an error about the set of folders. Webmail works.", voice: ["Outlook won't open. It says something about folders. Webmail's fine.", "Outlook just stopped opening this morning."], view: { now: "Outlook still won't open", fixedLine: "Outlook opens and my mail's all there.", retryAction: "tried opening Outlook", error: "Cannot start Microsoft Outlook. The set of folders cannot be opened.", app: "Outlook" } }),
  issueScenario({ id: "outlook_addin_crash", title: "Outlook crashing on an add-in", category: "Microsoft 365", subcategory: "Outlook", tier: "BASIC", symptom: "outlook_broken", issue: "OUTLOOK_ADDIN", rootCause: "A third-party COM add-in crashes Outlook as it starts.", direction: "It opens, then dies. Look at what the crash log says the faulting module is.", short: "Outlook closes itself after a few seconds", description: "{name} reports Outlook on {host} opens, then closes after a few seconds with no message.", voice: ["Outlook opens and then just disappears.", "It started after the revenue report thing got updated, I think. Outlook keeps closing."], view: { now: "Outlook still closes on me", fixedLine: "Outlook's staying open now.", retryAction: "reopened Outlook", app: "Outlook" } }),
  issueScenario({ id: "outlook_stale_credentials", title: "Outlook stale cached credentials", category: "Microsoft 365", subcategory: "Outlook", tier: "BASIC", symptom: "outlook_prompts", issue: "OUTLOOK_CREDENTIALS", rootCause: "A stale Office token on {host} no longer matches the account's password.", direction: "The account is fine on other devices. Look at what this computer has saved.", short: "Outlook keeps asking me to sign in", description: "{name} says Outlook on {host} prompts for a password repeatedly since a recent password change. The password works on the web.", voice: ["Outlook keeps asking me to sign in.", "I changed my password last week, and Outlook's been nagging me ever since."], view: { now: "it keeps asking me for my password", fixedLine: "No more prompts, Outlook's connected.", retryAction: "restarted Outlook", app: "Outlook" } }),
  issueScenario({ id: "outlook_ost_oversized", title: "Outlook offline data file damaged", category: "Microsoft 365", subcategory: "Outlook", tier: "INTERMEDIATE", symptom: "mail_stuck", issue: "OUTLOOK_OST", rootCause: "The local outlook.ost has errors, so Outlook stopped synchronizing.", direction: "Webmail has newer mail than Outlook. Why isn't this copy updating?", short: "New emails only show up on my phone", description: "{name} says new mail appears on their phone and webmail but not in Outlook on {host}. It's been stuck since yesterday.", voice: ["My phone gets emails, but Outlook on my computer doesn't.", "Outlook looks like it froze at yesterday afternoon."], view: { now: "Outlook still isn't getting new mail", fixedLine: "Outlook caught up and new mail's arriving.", retryAction: "checked Outlook again", app: "Outlook" } }),
  scenario({
    on: "device", id: "outlook_mailbox_full", title: "Mailbox over quota", category: "Microsoft 365", subcategory: "Exchange", tier: "BASIC", symptom: "mail_stuck",
    consoles: ["Microsoft Entra Admin Center"], rootCause: "{name}'s mailbox has reached its quota, so it can't send and soon can't receive.",
    paths: ["Entra > Mailboxes: enable the in-place archive"],
    short: "I can't send emails anymore", description: "{name} says sent mail stays in the Outbox on {host}, and Outlook shows a warning about storage.",
    voice: ["My emails are stuck in the Outbox and there's some warning at the top.", "I can't send anything, but I still get mail."],
    guide: { direction: "It's the mailbox rather than the computer. How much space is left?", tool: "entra", diagnosis: ["In Entra > Mailboxes, look up {username}. Usage is at the quota."], fix: ["Enable the in-place archive on {name}'s mailbox. Older mail moves there and frees most of the space."], verify: ["Mailboxes shows usage below 90%."] },
    view: { now: "Outlook still says my mailbox is full", fixedLine: "My mail went out and the warning's gone.", retryAction: "tried sending again", error: "Your mailbox is full. You may not be able to send or receive items.", app: "Outlook" },
    async fault(ctx, { employee }) {
      await ensureMailbox(employee.id, ctx.tx);
      await ctx.tx.employeeMailbox.update({ where: { employeeId: employee.id }, data: { usedGB: 49.8, quotaGB: 50, archiveEnabled: false } });
      return { check: `mailbox_has_space:${employee.id}` };
    },
  }),
  scenario({
    on: "device", id: "mail_forwarding_rule", title: "Unexpected mail forwarding", category: "Security", subcategory: "Exchange", tier: "INTERMEDIATE",
    consoles: ["Microsoft Entra Admin Center"], rootCause: "A forwarding address was set on {name}'s mailbox, sending copies to {forward}.",
    paths: ["Entra > Mailboxes: remove the forwarding address"], priority: "P2", impact: "Medium", urgency: "High",
    short: "Someone outside got my email", description: "{name} says an outside contact replied to a message they never sent them. Security asked IT to check the mailbox.",
    voice: ["Someone I've never emailed replied to something I sent internally. That can't be right."],
    guide: { direction: "Check where the mailbox's mail goes.", tool: "entra", affected: [{ label: "Forwards to", value: "{forward}" }], diagnosis: ["In Entra > Mailboxes, {username} has forwarding to {forward}."], fix: ["Remove the forwarding address."], verify: ["Mailboxes shows no forwarding."] },
    view: { now: "people are still getting copies, as far as I can tell", fixedLine: "That sounds like it's sorted, thank you.", retryAction: "checked with the contact", app: "Outlook" },
    async fault(ctx, { employee }) {
      const forward = ctx.rng.pick(["archive.backup.mail@outlook.test", "m.reports-22@webmail.test"]);
      await ensureMailbox(employee.id, ctx.tx);
      await ctx.tx.employeeMailbox.update({ where: { employeeId: employee.id }, data: { forwardingAddress: forward } });
      return { check: `mailbox_no_forwarding:${employee.id}`, data: { forward } };
    },
  }),
  scenario({
    on: "device", id: "shared_mailbox_request", title: "Delegate access to a mailbox", category: "Microsoft 365", subcategory: "Exchange", tier: "BASIC", type: "REQ",
    consoles: ["Microsoft Entra Admin Center"], rootCause: "{delegate} needs Full Access to {name}'s mailbox and doesn't have it.",
    paths: ["Entra > Mailboxes: add {delegate} as a delegate"],
    short: "Can {delegate} look after my mailbox while I'm out?", description: "{name} ({username}) will be out next week and needs {delegate} to have access to their mailbox. Approved by their manager.",
    voice: ["I'm out next week. Can {delegate} get into my mailbox? My manager's fine with it."],
    guide: { direction: "A delegation request on the mailbox.", tool: "entra", diagnosis: ["In Entra > Mailboxes look up {username}. {delegate} isn't a delegate."], fix: ["Add {delegate} as a delegate."], verify: ["{delegate} appears under Delegates."] },
    view: { now: "{delegate} says they still can't open it", fixedLine: "{delegate} can open it now, thanks.", retryAction: "asked {delegate} to try again", app: "Outlook" },
    async fault(ctx, { employee }) {
      await ensureMailbox(employee.id, ctx.tx);
      const peers = await ctx.tx.employee.findMany({ where: { departmentId: employee.departmentId, id: { not: employee.id }, employmentStatus: "ACTIVE" }, orderBy: { username: "asc" }, take: 12 });
      if (!peers.length) return null;
      const d = ctx.rng.pick(peers);
      return { check: `mailbox_delegate:${employee.id}:${d.username}`, data: { delegate: d.username } };
    },
  }),
  issueScenario({ id: "teams_cache_corrupt", title: "Teams cache corrupt", category: "Microsoft 365", subcategory: "Teams", tier: "BASIC", symptom: "teams_broken", issue: "TEAMS_CACHE", rootCause: "Teams' local cache on {host} is corrupt.", direction: "Teams on the web is fine, so it's local to this install.", short: "Teams shows me as away and chats don't update", description: "{name} says Teams on {host} shows stale chats and the wrong status. It's fine in the browser.", voice: ["Teams says I'm away all day, and messages show up an hour late.", "Teams looks frozen in time unless I use the website."], view: { now: "Teams still isn't updating", fixedLine: "Teams is up to date now.", retryAction: "restarted Teams", app: "Teams" } }),
  issueScenario({ id: "teams_camera_permission", title: "Camera blocked for desktop apps", category: "Microsoft 365", subcategory: "Teams", tier: "BASIC", symptom: "camera_broken", issue: "TEAMS_CAMERA_PRIVACY", rootCause: "Windows' privacy setting blocks desktop apps from the camera.", direction: "The camera hardware and driver look fine. What decides which apps may use it?", short: "Nobody can see me in Teams meetings", description: "{name} says their camera shows nothing in Teams on {host}. Device Manager shows no problem.", voice: ["The camera's just black in Teams. It worked last week.", "Everyone says they can't see me."], view: { now: "my camera's still black in Teams", fixedLine: "They can see me now.", retryAction: "tried a test call", error: "Teams can't access your camera.", app: "Teams" } }),
  issueScenario({ id: "teams_signin_loop", title: "Teams sign-in loop", category: "Microsoft 365", subcategory: "Teams", tier: "INTERMEDIATE", symptom: "teams_broken", issue: "TEAMS_TOKEN", rootCause: "The Web Account Manager token cache on {host} can't be decrypted.", direction: "The account works elsewhere. Teams can't keep its sign-in on this computer.", short: "Teams keeps going back to the sign-in screen", description: "{name} says Teams on {host} accepts their sign-in, then returns to the same screen, over and over.", voice: ["I sign in to Teams and it just asks me to sign in again.", "Teams is stuck in a loop."], view: { now: "Teams keeps looping back to the sign-in", fixedLine: "Teams stayed signed in this time.", retryAction: "signed in to Teams again", app: "Teams" } }),
  issueScenario({ id: "onedrive_sync_paused", title: "OneDrive sync engine stopped", category: "Microsoft 365", subcategory: "OneDrive", tier: "BASIC", issue: "ONEDRIVE_SYNC", rootCause: "The OneDrive sync engine on {host} has stopped.", direction: "The cloud copy is fine, but this computer has stopped syncing.", short: "My files aren't showing on my other computer", description: "{name} says files saved on {host} never show on OneDrive online. The tray icon has an error.", voice: ["I saved a file yesterday and it's not on OneDrive.", "OneDrive's icon has a red X."], view: { now: "OneDrive still shows the red X", fixedLine: "OneDrive caught up. All my files are there.", retryAction: "looked at OneDrive again", app: "OneDrive" } }),
  issueScenario({ id: "office_activation_failed", title: "Office activation token stale", category: "Software & Licensing", subcategory: "Activation", tier: "INTERMEDIATE", symptom: "office_unlicensed", issue: "OFFICE_ACTIVATION", rootCause: "The license is assigned, but the activation token on {host} is stale.", direction: "Check the license first. If it's assigned, the problem is on this computer.", short: "Word says it isn't activated", description: "{name} sees an activation error in Word on {host}. Other devices are fine.", voice: ["Word says activation failed, but only on this computer.", "It asks me to activate Office again and then gives an error."], view: { now: "Word still says activation failed", fixedLine: "Office activated.", retryAction: "reopened Word", error: "Product activation failed (0xC004F074).", app: "Word" } }),
  issueScenario({ id: "office_quick_repair", title: "Office program files damaged", category: "Software & Licensing", subcategory: "Office", tier: "BASIC", issue: "OFFICE_CORRUPT", rootCause: "Damaged Office program files make Word and Excel crash at launch.", direction: "All the Office apps crash the same way. Read the application error.", short: "Word and Excel crash as soon as I open them", description: "{name} says Office apps on {host} crash right after launch since an interrupted update.", voice: ["Word and Excel both crash right away.", "My laptop died during an update and now Office won't open."], view: { now: "Word still crashes right away", fixedLine: "Word and Excel open fine now.", retryAction: "tried opening Word", app: "Word" } }),
];

const WINDOWS: ScenarioDefinition[] = [
  issueScenario({ id: "disk_full", title: "C: drive full", category: "Windows", subcategory: "Storage", tier: "BASIC", symptom: "slow_computer", issue: "DISK_FULL", rootCause: "C: on {host} is nearly full of temporary files and update packages.", direction: "Check how much room the system drive has.", short: "My computer's crawling and won't let me save", description: "{name} says {host} is very slow and Excel refused to save for lack of space.", voice: ["Everything's slow and now it says it can't save.", "I keep getting low disk space pop-ups."], view: { now: "it still says there's no space", fixedLine: "Plenty of space now, and it's much quicker.", retryAction: "tried saving again", app: "Excel" } }),
  issueScenario({ id: "startup_bloat", title: "Slow boot from startup apps", category: "Windows", subcategory: "Performance", tier: "BASIC", symptom: "slow_computer", issue: "STARTUP_BLOAT", rootCause: "Too many startup apps delay {host}'s boot.", direction: "Only startup is slow. Look at what Diagnostics-Performance recorded.", short: "It takes five minutes to start up", description: "{name} says {host} takes around five minutes to be usable after signing in. It's fine after that.", voice: ["I can make a coffee before my computer's ready.", "Starting up takes forever, but it's fine afterward."], view: { now: "startup's still really slow", fixedLine: "It starts in under a minute now.", retryAction: "restarted my computer", app: null } }),
  issueScenario({ id: "runaway_process", title: "Runaway indexer process", category: "Windows", subcategory: "Performance", tier: "INTERMEDIATE", symptom: "slow_computer", issue: "RUNAWAY_PROCESS", rootCause: "An indexer helper is stuck at high CPU because its catalog is damaged.", direction: "The fan's loud and everything's slow. Is hardware at fault, or is something using the CPU?", short: "My laptop's fan is loud and everything lags", description: "{name} says {host} has been slow with the fan running constantly since this morning.", voice: ["The fan's going like crazy, and everything lags.", "It's slow even with nothing open."], view: { now: "it's still lagging", fixedLine: "It's quiet and quick again.", retryAction: "tried using it again", app: null } }),
  issueScenario({ id: "search_index_broken", title: "Windows Search catalog corrupt", category: "Windows", subcategory: "Search", tier: "BASIC", issue: "SEARCH_INDEX", rootCause: "The Windows Search catalog on {host} is corrupt.", direction: "Search returns nothing for files that exist.", short: "Search can't find anything on my computer", description: "{name} says Start menu and Explorer search return nothing on {host}.", voice: ["I type a filename I know exists and get nothing.", "Search isn't finding even my apps."], view: { now: "search still comes up empty", fixedLine: "Search finds my files again.", retryAction: "searched again", app: "Windows Search" } }),
  issueScenario({ id: "time_skew", title: "Clock skew breaks sign-in", category: "Windows", subcategory: "Time", tier: "INTERMEDIATE", symptom: "signin_fails", issue: "TIME_SKEW", rootCause: "{host}'s clock has drifted past the Kerberos tolerance.", direction: "The account's fine and other computers work. Compare the time on this computer with the domain.", short: "I can't open network drives, and my clock looks off", description: "{name} says {host} refuses network resources with a trust message. They also noticed the clock looks wrong.", voice: ["It says there's a time difference, and my clock's a few minutes ahead.", "Drives won't open and my clock's wrong."], view: { now: "it still says there's a time difference", fixedLine: "The clock's right and my drives open.", retryAction: "tried opening a drive", error: "There is a time and/or date difference between the client and server.", app: null } }),
  issueScenario({ id: "temp_profile", title: "Temporary user profile", category: "Windows", subcategory: "User Profile", tier: "INTERMEDIATE", issue: "TEMP_PROFILE", rootCause: "{name}'s profile registry entry is broken, so Windows gives them a temporary profile.", direction: "Windows said so itself at sign-in. Read the User Profile Service event.", short: "All my desktop files are gone!", description: "{name} says their desktop and documents vanished on {host}. A message mentioned a temporary profile.", voice: ["My desktop's empty and it says I'm signed in with a temporary profile!", "All my stuff's gone from the desktop."], view: { now: "my files still aren't there", fixedLine: "Everything's back, what a relief.", retryAction: "signed in again", error: "You've been signed in with a temporary profile.", app: null } }),
  issueScenario({ id: "explorer_crash_shell_ext", title: "Explorer crashing on a shell extension", category: "Windows", subcategory: "Shell", tier: "INTERMEDIATE", issue: "EXPLORER_EXTENSION", rootCause: "A third-party shell extension crashes explorer.exe.", direction: "Look at the faulting module in the crash.", short: "My taskbar keeps disappearing", description: "{name} says File Explorer closes and the taskbar flashes when right-clicking files on {host}.", voice: ["Every time I right-click a file everything flickers and the folder closes."], view: { now: "it still crashes when I right-click", fixedLine: "No more flicker.", retryAction: "right-clicked a file", app: "File Explorer" } }),
  issueScenario({ id: "power_plan", title: "Aggressive power plan", category: "Windows", subcategory: "Power", tier: "BASIC", issue: "POWER_PLAN", rootCause: "A kiosk power plan makes {host} sleep after a minute.", direction: "Check what the Kernel-Power events say about why it sleeps.", short: "My computer goes to sleep every minute", description: "{name} says {host} sleeps after about a minute without touching it, including during presentations.", voice: ["It keeps going to sleep while I'm reading.", "I have to keep moving the mouse."], view: { now: "it's still sleeping after a minute", fixedLine: "It stays awake now.", retryAction: "left it for a few minutes", app: null } }),
  issueScenario({ id: "wu_cache_corrupt", title: "Windows Update store damaged", category: "Windows", subcategory: "Windows Update", tier: "INTERMEDIATE", symptom: "updates_fail", issue: "WU_CACHE", rootCause: "The SoftwareDistribution store on {host} is damaged.", direction: "The service is running and the network's fine. Read the error code.", short: "Windows updates keep failing", description: "{name} says Settings shows update errors on {host} and asks them to retry. It's overdue.", voice: ["It says updates failed with some code, 0x80248007?", "IT keeps emailing me about updates and they keep failing."], view: { now: "updates still fail", fixedLine: "Updates went through.", retryAction: "clicked retry in Windows Update", error: "There were problems installing some updates (0x80248007).", app: "Windows Update" } }),
  scenario({
    on: "device", id: "windows_update_paused", title: "Updates paused and forgotten", category: "Windows", subcategory: "Windows Update", tier: "BASIC", symptom: "updates_fail",
    consoles: ["Remote Desktop Connection"], rootCause: "Someone paused updates on {host} and they've stayed paused.",
    paths: ["Remote Desktop > Settings > Windows Update: Resume updates"],
    short: "Compliance says my computer's missing updates", description: "{name} got a reminder that {host} is behind on updates. Windows Update isn't doing anything.",
    voice: ["I got an email that my updates are overdue, but Windows Update isn't doing anything."],
    guide: { direction: "Windows Update isn't failing. It isn't trying.", tool: "rdp", diagnosis: ["In Settings > Windows Update on {host}, updates are paused."], fix: ["Click Resume updates."], verify: ["Settings no longer shows updates paused."] },
    view: { now: "Windows Update still isn't doing anything", fixedLine: "It's checking for updates now.", retryAction: "opened Windows Update", app: "Windows Update" },
    async fault(ctx, { device }) {
      await ctx.tx.device.update({ where: { id: device.id }, data: { updatesPausedUntil: new Date(ctx.now.getTime() + 21 * DAY) } });
      return { check: `updates_not_paused:${device.id}` };
    },
  }),
  scenario({
    on: "device", id: "display_resolution_wrong", title: "Display resolution wrong", category: "Windows", subcategory: "Display", tier: "BASIC",
    consoles: ["Remote Desktop Connection"], rootCause: "{host}'s resolution was changed to {bad}.",
    paths: ["Remote Desktop > Settings > Display: set 1920 x 1080"],
    short: "Everything on my screen is huge and blurry", description: "{name} says text and icons on {host} are big and fuzzy since their child borrowed the keyboard.",
    voice: ["Everything's enormous and blurry.", "My screen looks stretched and fuzzy."],
    guide: { direction: "Check the display settings on this computer.", tool: "rdp", diagnosis: ["Settings > Display on {host} shows {bad}."], fix: ["Set the resolution to 1920 x 1080."], verify: ["Settings shows 1920 x 1080."] },
    view: { now: "my screen's still blurry", fixedLine: "It looks normal again.", retryAction: "looked at it again", app: null },
    async fault(ctx, { device }) {
      const bad = "1280 x 720";
      await ctx.tx.device.update({ where: { id: device.id }, data: { displayResolution: bad } });
      return { check: `display_resolution:${device.id}:1920_x_1080`, data: { bad } };
    },
  }),
  scenario({
    on: "device", id: "night_light", title: "Night light stuck on", category: "Windows", subcategory: "Display", tier: "BASIC", symptom: "display_color",
    consoles: ["Remote Desktop Connection"], rootCause: "Night light is on all day on {host}.",
    paths: ["Remote Desktop > Settings > Display: turn Night light off"],
    short: "My screen has gone orange", description: "{name} says {host}'s screen looks orange. External monitor test wasn't tried. They've tried changing brightness.",
    voice: ["Everything has an orange tint. Is my screen dying?"],
    guide: { direction: "Before blaming the panel, check whether Windows is doing this deliberately.", tool: "rdp", diagnosis: ["Settings > Display on {host} shows Night light on."], fix: ["Turn Night light off."], verify: ["Settings shows Night light off."] },
    view: { now: "it's still orange", fixedLine: "The colors are normal again.", retryAction: "looked at it again", app: null },
    async fault(ctx, { device }) {
      await ctx.tx.device.update({ where: { id: device.id }, data: { nightLightEnabled: true } });
      return { check: `night_light_off:${device.id}` };
    },
  }),
  scenario({
    on: "laptop", id: "bluetooth_off", title: "Bluetooth turned off", category: "Windows", subcategory: "Bluetooth", tier: "BASIC", symptom: "headset_broken",
    consoles: ["Remote Desktop Connection"], rootCause: "Bluetooth is off in Settings on {host}.",
    paths: ["Remote Desktop > Settings > Bluetooth & devices: turn Bluetooth on"],
    short: "My headset won't connect", description: "{name} says their wireless headset won't pair with {host} for calls. It connects to their phone fine.",
    voice: ["My headset connects to my phone but not my laptop.", "I can't find my headset on my laptop anymore."],
    guide: { direction: "The headset works elsewhere. Is the radio on?", tool: "rdp", diagnosis: ["Settings > Bluetooth & devices on {host}: Bluetooth is off. Device Manager shows the adapter healthy."], fix: ["Turn Bluetooth on."], verify: ["Settings shows Bluetooth on."] },
    view: { now: "my headset still won't connect", fixedLine: "My headset's connected.", retryAction: "tried connecting my headset", app: null },
    async fault(ctx, { device }) {
      await ctx.tx.device.update({ where: { id: device.id }, data: { bluetoothEnabled: false } });
      return { check: `bluetooth_on:${device.id}` };
    },
  }),
  issueScenario({ id: "device_cert_expired", title: "Wi-Fi authentication certificate expired", category: "Network", subcategory: "802.1X", tier: "INTERMEDIATE", symptom: "wifi_broken", issue: "CERT_STORE", on: "laptop", rootCause: "{host}'s computer certificate expired, so 802.1X authentication fails on corporate Wi-Fi.", direction: "Other laptops connect, and so does this one on a hotspot. What does corporate Wi-Fi check about the computer?", short: "Corporate Wi-Fi won't connect, but my hotspot does", description: "{name} says {host} can't connect to corporate Wi-Fi this morning though colleagues can, and a phone hotspot works.", voice: ["My hotspot works, but the office Wi-Fi says it can't connect."], view: { now: "office Wi-Fi still says it can't connect", fixedLine: "I'm on office Wi-Fi again.", retryAction: "tried connecting again", app: null } }),
];

const INTUNE: ScenarioDefinition[] = [
  scenario({
    on: "device", id: "intune_unenrolled", title: "Device dropped out of Intune", category: "Device Management", subcategory: "Enrollment", tier: "INTERMEDIATE", where: { intuneEnrolled: true },
    consoles: ["Microsoft Intune Admin Center"], rootCause: "{host}'s Intune enrollment was lost, so it isn't managed.",
    paths: ["Intune > Devices > {host}: Enroll"],
    short: "Company Portal says my device isn't managed", description: "{name} can't install apps from Company Portal on {host}. It says the device isn't managed by the organization.",
    voice: ["Company Portal says this device isn't managed.", "I can't install anything from Company Portal."],
    guide: { direction: "Check whether Intune knows about this device.", tool: "intune", diagnosis: ["In Intune, {host} shows Not enrolled."], fix: ["Open {host} in Intune and click Enroll."], verify: ["{host} shows enrolled."] },
    view: { now: "Company Portal still says it isn't managed", fixedLine: "Company Portal works again.", retryAction: "reopened Company Portal", app: "Company Portal" },
    async fault(ctx, { device }) {
      await ctx.tx.device.update({ where: { id: device.id }, data: { intuneEnrolled: false } });
      return { check: `intune_enrolled:${device.id}` };
    },
  }),
  scenario({
    on: "device", id: "intune_stale_checkin", title: "Device hasn't checked in", category: "Device Management", subcategory: "Sync", tier: "BASIC", where: { intuneEnrolled: true },
    consoles: ["Microsoft Intune Admin Center"], rootCause: "{host} hasn't checked in for two weeks, so its policies and compliance are stale.",
    paths: ["Intune > Devices > {host}: Sync"],
    short: "A new app the team got never showed up", description: "{name} says an app their team was told to expect never arrived on {host}, and colleagues have had it for days.",
    voice: ["Everyone got the new app days ago, but it's not on mine."],
    guide: { direction: "Intune can't push to a device that isn't talking to it. When did it last check in?", tool: "intune", diagnosis: ["In Intune, {host}'s last check-in is two weeks old."], fix: ["Open {host} in Intune and click Sync."], verify: ["Last check-in is current."] },
    view: { now: "the new app still isn't there", fixedLine: "It looks up to date now.", retryAction: "looked again", app: "Company Portal" },
    async fault(ctx, { device }) {
      await ctx.tx.device.update({ where: { id: device.id }, data: { lastCheckIn: new Date(ctx.now.getTime() - 15 * DAY) } });
      return { check: `checked_in_since:${device.id}:${ctx.now.getTime()}` };
    },
  }),
  scenario({
    on: "device", id: "bitlocker_off", title: "BitLocker turned off", category: "Security", subcategory: "Encryption", tier: "BASIC", symptom: "compliance_flag", where: { encryptionEnabled: true },
    consoles: ["Microsoft Intune Admin Center", "Windows PowerShell"], rootCause: "BitLocker isn't on for {host}.",
    paths: ["Intune > {host}: enable BitLocker", "PowerShell: Enable-BitLocker"],
    short: "Security says my laptop isn't compliant", description: "Security Operations emailed {name} saying {host} fails a device check. {first} doesn't know what to do.",
    voice: ["Security says my computer isn't compliant, whatever that means."],
    guide: { direction: "Compliance has several rules. Find the one this device fails.", tool: "intune", diagnosis: ["Intune shows Encryption: off on {host}."], fix: ["Enable BitLocker on {host}."], powershell: ["Connect-Computer {host}", "Enable-BitLocker"], verify: ["{host} shows encrypted."] },
    view: { now: "Security says it's still flagged", fixedLine: "Security says it's fine now.", retryAction: "checked with Security", app: null },
    async fault(ctx, { device }) {
      await ctx.tx.device.update({ where: { id: device.id }, data: { encryptionEnabled: false, complianceStatus: "NONCOMPLIANT" } });
      return { check: `encryption_enabled:${device.id}` };
    },
  }),
  scenario({
    on: "device", id: "primary_user_wrong", title: "Wrong Intune primary user", category: "Device Management", subcategory: "Primary User", tier: "INTERMEDIATE", where: { intuneEnrolled: true },
    consoles: ["Microsoft Intune Admin Center"], rootCause: "{host}'s primary user points at {wrong}, so Company Portal targets the wrong person.",
    paths: ["Intune > Devices > {host}: Primary user > {name}"],
    short: "Company Portal shows someone else's apps", description: "{name} says Company Portal on {host} shows {wrong}'s name and the wrong apps. The laptop was reimaged after being borrowed.",
    voice: ["Company Portal thinks I'm {wrong}.", "It shows somebody else's name and apps on my laptop."],
    guide: { direction: "Who does Intune think owns this computer?", tool: "intune", diagnosis: ["{host}'s primary user in Intune is {wrong}."], fix: ["Set {host}'s primary user to {name}."], verify: ["Intune shows {name} as primary user."], note: "Search by the hostname in the ticket, because the device list now shows it under {wrong}." },
    view: { now: "Company Portal still shows the wrong person", fixedLine: "It shows my name and apps now.", retryAction: "reopened Company Portal", app: "Company Portal" },
    async fault(ctx, { employee, device }) {
      const other = await ctx.tx.employee.findFirst({ where: { departmentId: employee.departmentId, id: { not: employee.id }, employmentStatus: "ACTIVE" }, orderBy: { username: "asc" } });
      if (!other) return null;
      await ctx.tx.device.update({ where: { id: device.id }, data: { assignedEmployeeId: other.id } });
      return { check: `primary_user:${device.id}:${employee.id}`, data: { wrong: other.displayName } };
    },
  }),
  issueScenario({ id: "vpn_profile_missing", title: "VPN profile missing", category: "Network", subcategory: "VPN", tier: "BASIC", symptom: "vpn_fails", issue: "VPN_PROFILE", rootCause: "The Intune-deployed VPN profile isn't on {host}.", direction: "Is the VPN connection even there? RasClient has the error.", short: "The VPN option disappeared", description: "{name} says the {org:prefix}-VPN entry is gone from {host}'s network menu.", voice: ["The VPN option's just not there anymore.", "I click the network icon and there's no VPN."], view: { now: "the VPN option still isn't there", fixedLine: "It's back and connected.", retryAction: "looked in the network menu", app: "VPN client" } }),
];

const NETWORK: ScenarioDefinition[] = [
  scenario({
    on: "device", id: "wrong_static_ip", title: "Stale static IP address", category: "Network", subcategory: "IP Configuration", tier: "INTERMEDIATE", symptom: "no_network", where: { staticIp: false },
    consoles: ["Remote Desktop Connection"], rootCause: "{host} has a static address on the wrong subnet from a lab test.",
    paths: ["Remote Desktop (out-of-band if needed) > Settings > Network & internet: IP assignment: Automatic (DHCP)"],
    short: "I'm on the network but nothing opens", description: "{name} says {host} shows connected, but nothing internal or external opens. Others nearby are fine.",
    voice: ["It says connected, but nothing loads.", "The little network icon looks fine, but no websites or drives work."],
    guide: { direction: "Connected, but no connectivity. Check the IP configuration against what DHCP would give.", tool: "rdp", diagnosis: ["ipconfig on {host} shows {badIp}, a static address on the wrong subnet."], fix: ["In Settings > Network & internet, set IP assignment to Automatic (DHCP)."], powershell: ["Connect-Computer {host}", "ipconfig /all"], verify: ["IP assignment shows DHCP."] },
    view: { now: "nothing's loading", fixedLine: "Everything loads now.", retryAction: "tried a website", app: null },
    async fault(ctx, { device }) {
      const badIp = `192.168.77.${10 + Math.floor(ctx.rng.next() * 200)}`;
      await ctx.tx.device.update({ where: { id: device.id }, data: { staticIp: true, ipAddress: badIp } });
      return { check: `ip_dhcp:${device.id}`, data: { badIp } };
    },
  }),
  scenario({
    on: "device", id: "dhcp_client_stopped", title: "DHCP Client service stopped", category: "Network", subcategory: "Windows Service", tier: "INTERMEDIATE", symptom: "no_network", where: { services: { some: { serviceName: "Dhcp", status: "Running" } } },
    consoles: ["Remote Desktop Connection", "Windows PowerShell"], rootCause: "The DHCP Client service on {host} is stopped, so its lease won't renew.",
    paths: ["Remote Desktop > Services: Start DHCP Client", "Start-Service Dhcp"],
    short: "My network keeps dropping after lunch", description: "{name} says {host} loses network each day after an hour or so, and a restart doesn't always help.",
    voice: ["It works in the morning, then the network just goes.", "Limited connectivity, it says."],
    guide: { direction: "Look at what keeps an address on this computer.", tool: "rdp", diagnosis: ["Services on {host}: DHCP Client is stopped."], fix: ["Start DHCP Client."], powershell: ["Connect-Computer {host}", "Start-Service Dhcp"], verify: ["DHCP Client shows Running."] },
    view: { now: "the network dropped again", fixedLine: "It's stayed connected all afternoon.", retryAction: "checked the connection", app: null },
    async fault(ctx, { device }) {
      return (await stopService(ctx, device.id, "Dhcp")) ? { check: `service_running:${device.id}:Dhcp` } : null;
    },
  }),
  scenario({
    on: "device", id: "dns_client_stopped", title: "DNS Client service stopped", category: "Network", subcategory: "Windows Service", tier: "INTERMEDIATE", symptom: "no_network", where: { services: { some: { serviceName: "Dnscache", status: "Running" } } },
    consoles: ["Remote Desktop Connection", "Windows PowerShell"], rootCause: "The DNS Client service on {host} is stopped, so name lookups fail.",
    paths: ["Remote Desktop > Services: Start DNS Client", "Start-Service Dnscache"],
    short: "Websites won't load, but Teams calls still work", description: "{name} says websites and drives by name fail on {host} while an already-running call stayed connected.",
    voice: ["My call's fine, but no web pages load.", "It says server not found for everything."],
    guide: { direction: "Connections by address work and names don't. This one's only on this computer.", tool: "rdp", diagnosis: ["DNS server settings are right, but Services on {host} shows DNS Client stopped."], fix: ["Start DNS Client."], powershell: ["Connect-Computer {host}", "Start-Service Dnscache"], verify: ["DNS Client shows Running."] },
    view: { now: "pages still say server not found", fixedLine: "Websites load again.", retryAction: "reloaded the page", error: "Hmm, we can't reach this page. Server not found.", app: "Edge" },
    async fault(ctx, { device }) {
      return (await stopService(ctx, device.id, "Dnscache")) ? { check: `service_running:${device.id}:Dnscache` } : null;
    },
  }),
  scenario({
    on: "desktop", id: "ethernet_cable_unplugged", title: "Network cable unplugged", category: "Network", subcategory: "Physical", tier: "BASIC", symptom: "no_network",
    consoles: ["Remote Desktop Connection", "Service Desk"], rootCause: "{host}'s Ethernet cable came out during desk work.",
    paths: ["Out-of-band console: confirm Media disconnected", "Remote Desktop > Network Connections > Reconnect cable (on-site)"],
    short: "My desktop says no internet", description: "{name} says {host} shows no network this morning. Cleaners moved the desk overnight.",
    voice: ["It says not connected, with a little X on the icon.", "The cleaners moved my desk and now there's no internet."],
    guide: { direction: "The computer is offline, so use the out-of-band console and see what it reports about the link.", tool: "rdp", diagnosis: ["Remote Desktop can't reach {host}. Use Connect via out-of-band console.", "Network Connections shows Ethernet: Network cable unplugged, adapter and driver healthy."], fix: ["In Network Connections, click Reconnect cable (on-site visit)."], verify: ["Ethernet shows connected and {host} is online."] },
    view: { now: "there's still an X on the network icon", fixedLine: "We're back online, thanks.", retryAction: "looked at the network icon", app: null },
    async fault(ctx, { device }) {
      await ctx.tx.device.update({ where: { id: device.id }, data: { ethernetCableConnected: false } });
      await refreshConnectivity(device.id, ctx.tx);
      return { check: `cable_connected:${device.id}` };
    },
  }),
  scenario({
    on: "device", id: "proxy_setting", title: "Forced manual proxy", category: "Network", subcategory: "Proxy", tier: "ADVANCED", symptom: "no_network",
    consoles: ["Remote Desktop Connection"], rootCause: "A registry policy forces a dead proxy on {host}, so browsers fail while internal drives still work.",
    paths: ["Remote Desktop > Registry Editor: set ProxyEnable to 0", "Set-ItemProperty on the Internet Settings key"],
    short: "Internet's down on my computer, but drives work", description: "{name} says {host} can't open any websites. Network drives work fine. The proxy option in Settings is grayed out.",
    voice: ["No websites, but my drives are fine.", "It says proxy server isn't responding."],
    guide: { direction: "Internal resources work, websites fail, and the setting is grayed out. Something's enforcing it.", tool: "rdp", affected: [{ label: "Registry key", value: REGISTRY_PROXY_PATH }], diagnosis: [`In Registry Editor on {host}, ${REGISTRY_PROXY_PATH} has ProxyEnable=1.`], fix: ["Set ProxyEnable to 0."], powershell: ["Connect-Computer {host}", `Set-ItemProperty -Path "${REGISTRY_PROXY_PATH}" -Name ProxyEnable -Value 0`], verify: ["ProxyEnable is 0."] },
    view: { now: "websites still say the proxy isn't responding", fixedLine: "Websites work again.", retryAction: "reloaded a page", error: "The proxy server isn't responding.", app: "Edge" },
    async fault(ctx, { device }) {
      await ctx.tx.registryValue.upsert({ where: { deviceId_path_name: { deviceId: device.id, path: REGISTRY_PROXY_PATH, name: "ProxyEnable" } }, create: { deviceId: device.id, path: REGISTRY_PROXY_PATH, name: "ProxyEnable", type: "REG_DWORD", data: "1" }, update: { data: "1" } });
      return { check: `proxy_disabled:${device.id}` };
    },
  }),
  scenario({
    on: "laptop", id: "wifi_driver_missing", title: "Wi-Fi driver missing", category: "Drivers", subcategory: "Network Adapter", tier: "ADVANCED", multiStep: true, symptom: "no_network", weight: 2,
    consoles: ["Remote Desktop Connection"], rootCause: "{host}'s Wi-Fi driver is gone after a failed update (Code 28), and with no cable in, it has no network.",
    paths: ["Out-of-band console > Device Manager > {driver} > Update driver > Browse my computer: pick the compatible package"],
    short: "My laptop won't connect to anything", description: "{name} says {host} shows no Wi-Fi networks since last night's update. There's no cable at their desk.",
    voice: ["There's no Wi-Fi option at all since the update last night.", "My laptop can't see any Wi-Fi networks. My phone sees them fine."],
    guide: { direction: "It's offline, so go below Windows. Which device has a problem?", tool: "rdp", affected: [{ label: "Device", value: "{driver}" }], diagnosis: ["Remote Desktop can't reach {host}. Connect via the out-of-band console.", "Device Manager shows {driver} with Code 28: the driver isn't installed."], fix: ["Device Manager > {driver} > Update driver > Browse my computer.", "Choose a package marked compatible with this hardware. A package for different hardware is refused."], verify: ["{driver} shows This device is working properly and {host} is online."] },
    view: { now: "it still can't see any Wi-Fi networks", fixedLine: "Wi-Fi's back and I'm connected.", retryAction: "looked for Wi-Fi networks", app: null },
    async fault(ctx, { device }) {
      const d = await driverRow(ctx, device.id, isAdapter("wifiEnabled"));
      if (!d) return null;
      await ctx.tx.deviceDriver.update({ where: { id: d.id }, data: { problemCode: 28, version: "Not installed", previousVersion: null } });
      await ctx.tx.device.update({ where: { id: device.id }, data: { ethernetCableConnected: false, wifiEnabled: true } });
      await pnpEvent(ctx, device.id, d.instanceId, d.friendlyName, 411, "failed to start. The drivers for this device are not installed (Code 28).");
      await refreshConnectivity(device.id, ctx.tx);
      return { check: `driver_ok:${d.id}&&device_online:${device.id}`, data: { driver: d.friendlyName, driverId: d.id } };
    },
  }),
  scenario({
    on: "desktop", id: "ethernet_driver_missing", title: "Ethernet driver missing", category: "Drivers", subcategory: "Network Adapter", tier: "ADVANCED", multiStep: true, symptom: "no_network", weight: 2,
    consoles: ["Remote Desktop Connection"], rootCause: "{host}'s Ethernet driver is missing (Code 28). It's a desktop, so it has no other way onto the network.",
    paths: ["Out-of-band console > Device Manager > {driver} > Update driver > Browse my computer: pick the compatible package"],
    short: "No internet on my desktop after the update", description: "{name} says {host} has shown no network since the restart after last night's updates. The cable's plugged in and the switch light is on.",
    voice: ["It has an X on the network icon since the update. The cable's plugged in.", "Nothing's connecting. I checked the cable."],
    guide: { direction: "The cable's fine and it's offline. Use the out-of-band console and look at the adapter.", tool: "rdp", affected: [{ label: "Device", value: "{driver}" }], diagnosis: ["Connect to {host} via the out-of-band console.", "Device Manager shows {driver} with Code 28."], fix: ["Device Manager > {driver} > Update driver > Browse my computer, then choose the compatible package."], verify: ["{driver} works and {host} is online."] },
    view: { now: "there's still no network", fixedLine: "We're back online.", retryAction: "checked the network icon", app: null },
    async fault(ctx, { device }) {
      const d = await driverRow(ctx, device.id, isAdapter("ethernetEnabled"));
      if (!d) return null;
      await ctx.tx.deviceDriver.update({ where: { id: d.id }, data: { problemCode: 28, version: "Not installed", previousVersion: null } });
      await pnpEvent(ctx, device.id, d.instanceId, d.friendlyName, 411, "failed to start. The drivers for this device are not installed (Code 28).");
      await refreshConnectivity(device.id, ctx.tx);
      return { check: `driver_ok:${d.id}&&device_online:${device.id}`, data: { driver: d.friendlyName, driverId: d.id } };
    },
  }),
];

const PRINT_GPO: ScenarioDefinition[] = [
  scenario({
    on: "employee", id: "mapped_drive_gpo_unlinked", title: "Drive-mapping GPO unlinked", category: "Group Policy", subcategory: "Drive Mapping", tier: "ADVANCED", symptom: "drive_missing", weight: 2, where: { department: { name: "Finance" } },
    consoles: ["Active Directory Users and Computers", "Windows PowerShell"], rootCause: "\"Map Network Drives - Finance\" was unlinked from the Finance OU, so nobody gets the drive at next sign-in.",
    paths: ["Group Policy: link the GPO back to the Finance OU"],
    short: "The Finance drive isn't there after I signed in", description: "{name} says the Finance drive letter is gone. A colleague who hasn't restarted still has it.",
    voice: ["My S: drive's gone. Maria hasn't restarted and she still has hers.", "I restarted and lost the Finance drive."],
    guide: { direction: "This is more than one person, in stages, as people sign in again. What creates the drive letter?", tool: "aduc", affected: [{ label: "GPO", value: "Map Network Drives - Finance" }], diagnosis: ["Group Policy: Map Network Drives - Finance isn't linked to {org:adDomain}/Finance."], fix: ["Link the GPO to {org:adDomain}/Finance."], verify: ["The GPO shows a link to Finance."] },
    view: { now: "the drive still isn't there", fixedLine: "The drive's back.", retryAction: "signed out and back in", app: "File Explorer" },
    async fault(ctx) {
      const gpo = await ctx.tx.groupPolicyObject.findUnique({ where: { name: "Map Network Drives - Finance" } });
      const ou = await ctx.tx.organizationalUnit.findFirst({ where: { path: ouPath("Finance") } });
      if (!gpo || !ou) return null;
      if (ctx.busy.has(gpo.id)) return null;
      const { count } = await ctx.tx.gPOLink.deleteMany({ where: { gpoId: gpo.id, ouId: ou.id } });
      return count ? { check: `gpo_linked:${gpo.id}:${ou.id}`, data: { gpoId: gpo.id } } : null;
    },
  }),
  scenario({
    on: "employee", id: "gpo_restriction_wrong_ou", title: "Restriction GPO linked to the wrong OU", category: "Group Policy", subcategory: "Security Filtering", tier: "ADVANCED", weight: 2, where: { department: { name: "Finance" } },
    consoles: ["Active Directory Users and Computers"], rootCause: "\"Desktop Restriction Policy - Standard Users\" was linked to the Finance OU by mistake, locking down Finance desktops.",
    paths: ["Group Policy: unlink the GPO from the Finance OU"],
    short: "Control Panel is blocked on my computer", description: "{name} says Control Panel and some right-click options are now blocked on their computer. Several Finance people have the same message.",
    voice: ["It says this operation has been canceled due to restrictions.", "We can't change our default printer anymore. It's blocked."],
    guide: { direction: "A whole department, overnight, with a restrictions message. What policies apply there, and should they?", tool: "aduc", affected: [{ label: "GPO", value: "Desktop Restriction Policy - Standard Users" }], diagnosis: ["gpresult for a Finance user lists Desktop Restriction Policy - Standard Users.", "The GPO's links include {org:adDomain}/Finance, which isn't one of the frontline OUs it's meant for."], fix: ["Unlink the GPO from {org:adDomain}/Finance only. Keep its other links."], verify: ["The GPO no longer lists Finance."] },
    view: { now: "it still says it's blocked by restrictions", fixedLine: "Control Panel opens again.", retryAction: "tried opening Control Panel", error: "This operation has been canceled due to restrictions in effect on this computer.", app: null },
    async fault(ctx) {
      const gpo = await ctx.tx.groupPolicyObject.findUnique({ where: { name: "Desktop Restriction Policy - Standard Users" } });
      const ou = await ctx.tx.organizationalUnit.findFirst({ where: { path: ouPath("Finance") } });
      if (!gpo || !ou || ctx.busy.has(gpo.id)) return null;
      await ctx.tx.gPOLink.upsert({ where: { gpoId_ouId: { gpoId: gpo.id, ouId: ou.id } }, create: { gpoId: gpo.id, ouId: ou.id }, update: {} });
      return { check: `gpo_not_linked:${gpo.id}:${ou.id}`, data: { gpoId: gpo.id } };
    },
  }),
  scenario({
    on: "device", id: "printer_queue_stuck", title: "Print queue stuck", category: "Printing", subcategory: "Queue", tier: "BASIC", symptom: "cant_print",
    consoles: ["Printer Management"], rootCause: "A corrupt job is blocking {printer}'s queue.",
    paths: ["Printer Management > {printer}: Clear Queue"],
    short: "My print jobs just sit there", description: "{name} says documents sent to {printer} never come out, and the queue keeps growing.",
    voice: ["It says printing, but nothing comes out.", "I've sent it five times now."],
    guide: { direction: "The printer's online and its spooler's running. What's the queue doing?", tool: "printers", affected: [{ label: "Printer", value: "{printer}" }], diagnosis: ["Printer Management: {printer} has many queued jobs, none completing."], fix: ["Click Clear Queue on {printer}."], verify: ["The queue is empty."] },
    view: { now: "nothing's coming out of {printer}", fixedLine: "It printed straight away.", retryAction: "printed a test page", app: null },
    async fault(ctx) {
      const p = await healthyPrinter(ctx);
      if (!p) return null;
      await ctx.tx.printer.update({ where: { id: p.id }, data: { queuedJobs: 8 + Math.floor(ctx.rng.next() * 20) } });
      return { check: `print_queue_clear:${p.id}`, data: { printerId: p.id, printer: p.name } };
    },
  }),
  scenario({
    on: "device", id: "printer_toner", title: "Printer out of toner", category: "Printing", subcategory: "Consumables", tier: "BASIC", symptom: "cant_print",
    consoles: ["Printer Management"], rootCause: "{printer} is out of toner.",
    paths: ["Printer Management > {printer}: Replace toner (on-site, uses a spare from parts)"],
    short: "The printer's pages are coming out blank and streaky", description: "{name} says everything from {printer} prints faded and streaked.",
    voice: ["Pages come out really faint with streaks.", "It's printing almost nothing."],
    guide: { direction: "It's printing, just badly. Look at the printer's consumables.", tool: "printers", affected: [{ label: "Printer", value: "{printer}" }], diagnosis: ["Printer Management: {printer} shows consumables Low Toner."], fix: ["Click Replace toner on {printer}. It uses one compatible toner from spare parts."], verify: ["Consumables shows OK and toner stock has gone down by one."] },
    view: { now: "the pages are still faint", fixedLine: "The printouts look good again.", retryAction: "printed another page", app: null },
    async fault(ctx) {
      const p = await healthyPrinter(ctx);
      if (!p) return null;
      await ctx.tx.printer.update({ where: { id: p.id }, data: { consumablesStatus: "Low Toner" } });
      return { check: `printer_consumables_ok:${p.id}`, data: { printerId: p.id, printer: p.name } };
    },
  }),
  scenario({
    on: "device", id: "printer_fuser", title: "Printer fuser failed", category: "Printing", subcategory: "Hardware", tier: "INTERMEDIATE", symptom: "cant_print",
    consoles: ["Printer Management"], rootCause: "{printer}'s fuser has worn out, and it wants a maintenance kit.",
    paths: ["Printer Management > {printer}: Replace fuser kit (on-site, uses a spare from parts)"],
    short: "Toner rubs off the pages and the printer shows an error", description: "{name} says printouts from {printer} smudge when touched and its panel shows 'Maintenance Needed'.",
    voice: ["The ink smears right off the paper.", "The screen on the printer says maintenance kit needed."],
    guide: { direction: "Loose toner points at the part that bonds it to paper.", tool: "printers", affected: [{ label: "Printer", value: "{printer}" }], diagnosis: ["Printer Management: {printer} shows Needs Maintenance."], fix: ["Click Replace fuser kit on {printer}. It uses one compatible kit from spare parts."], verify: ["Consumables shows OK."] },
    view: { now: "pages still smudge", fixedLine: "The pages come out clean.", retryAction: "printed another page", app: null },
    async fault(ctx) {
      const p = await healthyPrinter(ctx);
      if (!p) return null;
      await ctx.tx.printer.update({ where: { id: p.id }, data: { consumablesStatus: "Needs Maintenance" } });
      return { check: `printer_consumables_ok:${p.id}`, data: { printerId: p.id, printer: p.name } };
    },
  }),
  scenario({
    on: "device", id: "printer_wrong_default", title: "Wrong default printer", category: "Printing", subcategory: "Client", tier: "BASIC", symptom: "cant_print",
    consoles: ["Remote Desktop Connection"], rootCause: "{host}'s default printer is {wrongPrinter}, so jobs go to another floor.",
    paths: ["Remote Desktop > Settings > Printers & scanners: set {printer} as default"],
    short: "My printouts keep going somewhere else", description: "{name} says print jobs from {host} never reach {printer}. Someone found their pages on another floor.",
    voice: ["Someone upstairs brought me my printouts.", "I print and nothing comes out at my printer, but there's no error."],
    guide: { direction: "No errors and jobs complete, so where are they going?", tool: "rdp", affected: [{ label: "Should be default", value: "{printer}" }], diagnosis: ["Settings > Printers & scanners on {host}: the default is {wrongPrinter}."], fix: ["Set {printer} as the default."], verify: ["{printer} shows as default."] },
    view: { now: "my printouts still aren't at {printer}", fixedLine: "It came out right next to me.", retryAction: "printed something", app: null },
    async fault(ctx, { device }) {
      await ensureDeviceSettings(device.id, ctx.tx);
      const printers = await ctx.tx.printer.findMany({ where: { status: "Online" }, orderBy: { name: "asc" } });
      const pair = ctx.rng.shuffle(printers.filter((p) => !ctx.busy.has(p.id))).slice(0, 2);
      if (pair.length < 2) return null;
      await ctx.tx.devicePrinter.deleteMany({ where: { deviceId: device.id, printerId: { in: pair.map((p) => p.id) } } });
      await ctx.tx.devicePrinter.updateMany({ where: { deviceId: device.id }, data: { isDefault: false } });
      await ctx.tx.devicePrinter.create({ data: { deviceId: device.id, printerId: pair[0].id, isDefault: false } });
      await ctx.tx.devicePrinter.create({ data: { deviceId: device.id, printerId: pair[1].id, isDefault: true } });
      return { check: `default_printer:${device.id}:${pair[0].id}`, data: { printer: pair[0].name, printerId: pair[0].id, wrongPrinter: pair[1].name } };
    },
  }),
  scenario({
    on: "device", id: "printer_missing_on_device", title: "Printer connection missing", category: "Printing", subcategory: "Client", tier: "BASIC", symptom: "cant_print",
    consoles: ["Remote Desktop Connection"], rootCause: "{host} has no connection to {printer}; the others on the floor still work.",
    paths: ["Remote Desktop > Settings > Printers & scanners: Add {printer}"],
    short: "I can print downstairs, but not near my desk", description: "{name} says {printer}, near their desk, isn't in the list on {host}. Other printers work.",
    voice: ["I can print downstairs, but not near my desk.", "The printer by my desk isn't in the list."],
    guide: { direction: "The printer itself works for others. Is it on this computer's list?", tool: "rdp", affected: [{ label: "Printer", value: "{printer}" }], diagnosis: ["Settings > Printers & scanners on {host} doesn't list {printer}."], fix: ["Add {printer}."], verify: ["{printer} is listed on {host}."] },
    view: { now: "{printer} still isn't in my list", fixedLine: "It's in the list and it printed.", retryAction: "looked in the print dialog", app: null },
    async fault(ctx, { device }) {
      await ensureDeviceSettings(device.id, ctx.tx);
      const p = await healthyPrinter(ctx);
      if (!p) return null;
      await ctx.tx.devicePrinter.deleteMany({ where: { deviceId: device.id, printerId: p.id } });
      return { check: `printer_connected:${device.id}:${p.id}`, data: { printerId: p.id, printer: p.name } };
    },
  }),
];

const SECURITY_SERVICES: ScenarioDefinition[] = [
  scenario({
    on: "device", id: "defender_stopped", title: "Defender service stopped", category: "Security", subcategory: "Endpoint Protection", tier: "BASIC", symptom: "compliance_flag", where: { services: { some: { serviceName: "WinDefend", status: "Running" } } },
    consoles: ["Remote Desktop Connection", "Windows PowerShell"], rootCause: "Microsoft Defender's service on {host} is stopped.",
    paths: ["Remote Desktop > Services: Start Windows Defender Service", "Start-Service WinDefend"],
    short: "A red shield icon won't go away", description: "{name} says Windows Security on {host} shows a warning, and an email said their device needs attention.",
    voice: ["There's a red X on the shield in the corner.", "It says my virus protection is off."],
    guide: { direction: "Windows Security is showing a warning. Is its service up?", tool: "rdp", diagnosis: ["Services on {host}: WinDefend is stopped."], fix: ["Start WinDefend."], powershell: ["Connect-Computer {host}", "Start-Service WinDefend"], verify: ["WinDefend shows Running."] },
    view: { now: "the red X is still there", fixedLine: "It's green now.", retryAction: "looked at the shield", app: "Windows Security" },
    async fault(ctx, { device }) {
      return (await stopService(ctx, device.id, "WinDefend")) ? { check: `service_running:${device.id}:WinDefend` } : null;
    },
  }),
  scenario({
    on: "device", id: "firewall_service_stopped", title: "Firewall service stopped", category: "Security", subcategory: "Firewall", tier: "BASIC", symptom: "compliance_flag", where: { services: { some: { serviceName: "MpsSvc", status: "Running" } } },
    consoles: ["Remote Desktop Connection", "Windows PowerShell"], rootCause: "Windows Firewall's service on {host} is stopped.",
    paths: ["Remote Desktop > Services: Start Windows Defender Firewall", "Start-Service MpsSvc"],
    short: "Security flagged my computer's firewall", description: "A security report lists {host} with no active firewall. {name} didn't change anything.",
    voice: ["I got told my firewall's off. I didn't touch it."],
    guide: { direction: "Check the service behind the firewall on this computer.", tool: "rdp", diagnosis: ["Services on {host}: MpsSvc is stopped."], fix: ["Start MpsSvc."], powershell: ["Connect-Computer {host}", "Start-Service MpsSvc"], verify: ["MpsSvc shows Running."] },
    view: { now: "the report still flags my computer", fixedLine: "Security says it's clear.", retryAction: "checked with Security", app: null },
    async fault(ctx, { device }) {
      return (await stopService(ctx, device.id, "MpsSvc")) ? { check: `service_running:${device.id}:MpsSvc` } : null;
    },
  }),
  scenario({
    on: "device", id: "wuauserv_disabled", title: "Windows Update service disabled", category: "Windows", subcategory: "Windows Update", tier: "INTERMEDIATE", multiStep: true, symptom: "updates_fail", where: { services: { some: { serviceName: "wuauserv", status: "Running" } } },
    consoles: ["Remote Desktop Connection", "Windows PowerShell"], rootCause: "The Windows Update service on {host} has been set to Disabled.",
    paths: ["Remote Desktop > Services: set startup type to Automatic, then Start", "Set-Service wuauserv -StartupType Automatic; Start-Service wuauserv"],
    short: "Windows Update gives an error straight away", description: "{name} says Settings shows error 0x80070422 on {host} immediately when checking for updates.",
    voice: ["It gives 0x80070422 the second I click check for updates."],
    guide: { direction: "That code means a service can't start. Starting alone won't work, so check its startup type.", tool: "rdp", diagnosis: ["Services on {host}: Windows Update is Stopped and Disabled."], fix: ["Set the startup type to Automatic.", "Start the service."], powershell: ["Connect-Computer {host}", "Set-Service wuauserv -StartupType Automatic", "Start-Service wuauserv"], verify: ["Windows Update shows Running and Automatic."] },
    view: { now: "it still gives that error", fixedLine: "It's checking for updates now.", retryAction: "clicked check for updates", error: "There were some problems installing updates (0x80070422).", app: "Windows Update" },
    async fault(ctx, { device }) {
      const svc = await ctx.tx.deviceService.findUnique({ where: { deviceId_serviceName: { deviceId: device.id, serviceName: "wuauserv" } } });
      if (!svc) return null;
      await ctx.tx.deviceService.update({ where: { id: svc.id }, data: { status: "Stopped", startType: "Disabled" } });
      return { check: `service_running:${device.id}:wuauserv&&service_not_disabled:${device.id}:wuauserv` };
    },
  }),
  scenario({
    on: "device", id: "rdp_disabled", title: "Remote Desktop turned off", category: "Remote Access", subcategory: "Remote Desktop", tier: "INTERMEDIATE", where: { remoteDesktopEnabled: true },
    consoles: ["Remote Desktop Connection"], rootCause: "Remote Desktop is off on {host}.",
    paths: ["Out-of-band console > Settings > System > Remote Desktop: turn it on", "Intune > {host}: enable Remote Desktop"],
    short: "I can't remote into my office computer", description: "{name} says Remote Desktop to {host} from home fails since last week. The computer's on.",
    voice: ["I can't remote in. It says it can't connect, but the computer's on.", "My remote connection to the office stopped working."],
    guide: { direction: "The computer's online but refuses Remote Desktop. It isn't the network.", tool: "rdp", diagnosis: ["Connecting fails with a message that Remote Desktop is off. Use the out-of-band console, or see the setting in Intune."], fix: ["In Settings > System > Remote Desktop on {host}, turn Remote Desktop on."], verify: ["A normal Remote Desktop connection to {host} works."] },
    view: { now: "I still can't connect", fixedLine: "I can remote in again.", retryAction: "tried connecting again", app: "Remote Desktop" },
    async fault(ctx, { device }) {
      await ctx.tx.device.update({ where: { id: device.id }, data: { remoteDesktopEnabled: false } });
      return { check: `remote_desktop_enabled:${device.id}` };
    },
  }),
  scenario({
    on: "device", id: "local_admin_request", title: "Temporary local admin request", category: "Security", subcategory: "Local Accounts", tier: "BASIC", type: "REQ",
    consoles: ["Remote Desktop Connection"], rootCause: "{name} has an approved exception for local admin on {host}, and it isn't set up.",
    paths: ["Remote Desktop > Local Users and Groups: make the user a local administrator"],
    short: "Approved local admin on my computer", description: "{name} ({username}) has a Security-approved exception (SEC-EXC-{exception}) for local admin rights on {host} to run vendor maintenance tools.",
    voice: ["Security approved my exception SEC-EXC-{exception}. It's for the vendor tool."],
    guide: { direction: "A local account change on this computer, and only this one.", tool: "rdp", affected: [{ label: "Exception", value: "SEC-EXC-{exception}" }], diagnosis: ["Local Users on {host}: {username} isn't an administrator."], fix: ["Make {username} a local administrator on {host}."], verify: ["Local Users shows {username} as an administrator."] },
    view: { now: "the tool still asks for an admin password", fixedLine: "The tool runs now.", retryAction: "tried running the tool", app: null },
    async fault(ctx, { employee, device }) {
      await ctx.tx.localUser.upsert({ where: { deviceId_username: { deviceId: device.id, username: employee.username } }, create: { deviceId: device.id, username: employee.username, fullName: employee.displayName, enabled: true, isLocalAdmin: false }, update: { isLocalAdmin: false, enabled: true } });
      return { check: `local_admin:${device.id}:${employee.username}`, data: { exception: String(1000 + Math.floor(ctx.rng.next() * 8999)) } };
    },
  }),
  scenario({
    on: "device", id: "rogue_local_admin", title: "Unapproved local administrator", category: "Security", subcategory: "Local Accounts", tier: "INTERMEDIATE",
    consoles: ["Remote Desktop Connection"], rootCause: "An unknown local account, {rogue}, has administrator rights on {host}.",
    paths: ["Remote Desktop > Local Users and Groups: remove admin rights from {rogue} or disable it"], priority: "P2", impact: "Medium", urgency: "High",
    short: "Security found an extra admin on my computer", description: "A Security scan found an unexpected local administrator on {host}, which is assigned to {name}. {first} says they didn't create it.",
    voice: ["Security says there's another admin on my computer. It wasn't me."],
    guide: { direction: "Compare the local administrators with the image's expected accounts.", tool: "rdp", affected: [{ label: "Account", value: "{rogue}" }], diagnosis: ["Local Users on {host} lists {rogue} as an administrator. It isn't on the standard image."], fix: ["Remove administrator rights from {rogue} or disable it."], verify: ["{rogue} no longer has administrator rights."] },
    view: { now: "Security says it's still there", fixedLine: "Security says it's clear.", retryAction: "checked with Security", app: null },
    async fault(ctx, { device }) {
      const rogue = ctx.rng.pick(["svc_tmp", "helpdesk2", "support_local"]);
      await ctx.tx.localUser.upsert({ where: { deviceId_username: { deviceId: device.id, username: rogue } }, create: { deviceId: device.id, username: rogue, fullName: "", enabled: true, isLocalAdmin: true }, update: { enabled: true, isLocalAdmin: true } });
      return { check: `not_local_admin:${device.id}:${rogue}`, data: { rogue } };
    },
  }),
  issueScenario({ id: "malware_detected", title: "Defender detection not remediated", category: "Security", subcategory: "Endpoint Protection", tier: "INTERMEDIATE", issue: "MALWARE", priority: "P2", impact: "Medium", urgency: "High", rootCause: "A trojan was detected on {host}, with no action taken yet.", direction: "Read the Defender event, then remove it the way the security tool intends.", short: "A virus warning popped up", description: "{name} says a Windows Security message appeared on {host} after opening an invoice attachment.", voice: ["A warning popped up about a threat after I opened an invoice.", "It says threat found. Should I be worried?"], view: { now: "the warning's still there", fixedLine: "The scan cleaned it up and the warning's gone.", retryAction: "looked at Windows Security", app: "Windows Security" } }),
];

/** A driver fault with a real Device Manager symptom. */
function driverRegression(id: string, title: string, adapter: "wifiEnabled" | "ethernetEnabled", bad: string, base: string, on: "laptop" | "desktop", voice: string[], short: string, description: string): ScenarioDefinition {
  return scenario({
    on, id, title, category: "Drivers", subcategory: "Network Adapter", tier: "ADVANCED", multiStep: true, symptom: "no_network", weight: 2,
    consoles: ["Remote Desktop Connection"], rootCause: `Driver ${bad} for {driver} on {host} is defective.`,
    paths: ["Out-of-band console > Device Manager > {driver} > Roll Back Driver"],
    short, description, voice,
    guide: { direction: "It's offline since an update. Use the out-of-band console, and check the driver's status and date.", tool: "rdp", affected: [{ label: "Device", value: "{driver}" }], diagnosis: ["Connect to {host} via the out-of-band console.", `Device Manager > {driver} > Properties shows a problem code, driver ${bad}.`], fix: ["Click Roll Back Driver on {driver}."], verify: [`{driver} is back on ${base} and {host} is online.`] },
    view: { now: "it still can't connect", fixedLine: "It's connected again.", retryAction: "tried connecting", app: null },
    async fault(ctx, { device }) {
      const d = await driverRow(ctx, device.id, isAdapter(adapter));
      if (!d) return null;
      const v = catalogVersion(d.instanceId, bad);
      await ctx.tx.deviceDriver.update({ where: { id: d.id }, data: { version: bad, previousVersion: base, driverDate: v ? new Date(v.date) : undefined } });
      if (adapter === "wifiEnabled") await ctx.tx.device.update({ where: { id: device.id }, data: { ethernetCableConnected: false } });
      await pnpEvent(ctx, device.id, d.instanceId, d.friendlyName, 411, `problem started after driver ${bad} installed.`);
      await refreshConnectivity(device.id, ctx.tx);
      return { check: `driver_ok:${d.id}&&device_online:${device.id}`, data: { driver: d.friendlyName, driverId: d.id } };
    },
  });
}

const DRIVERS: ScenarioDefinition[] = [
  driverRegression("wifi_driver_regression", "Wi-Fi driver regression", "wifiEnabled", "23.70.0.3", "23.60.0.10", "laptop", ["Wi-Fi dropped after an update last night and it won't come back."], "Wi-Fi stopped working after an update", "{name} says Wi-Fi on {host} stopped working overnight, and shows an error. There's no Ethernet at their desk."),
  driverRegression("nic_regression", "Ethernet driver regression", "ethernetEnabled", "12.19.3.0", "12.19.2.45", "desktop", ["The network icon says disconnected since the update, and I checked the cable."], "No network after last night's restart", "{name} says {host} has no network since a restart. The cable's fine and the switch port's light is on."),
  scenario({
    on: "device", id: "audio_driver_outdated", title: "Outdated audio driver (restart required)", category: "Drivers", subcategory: "Audio", tier: "INTERMEDIATE", multiStep: true, symptom: "no_audio",
    consoles: ["Remote Desktop Connection"], rootCause: "{driver} on {host} runs an old driver that fails on the current build. The update takes effect only after a restart.",
    paths: ["Remote Desktop > Device Manager > {driver} > Update driver, then restart the computer"],
    short: "No sound from my computer", description: "{name} says {host} has no sound since a Windows update. The headset and speakers both stay silent.",
    voice: ["There's no sound at all, on speakers or headset.", "The sound icon has a red X."],
    guide: { direction: "No sound from any output. Check the audio device's status and driver age.", tool: "rdp", affected: [{ label: "Device", value: "{driver}" }], diagnosis: ["Device Manager: {driver} shows Code 10, driver 6.0.9400.1 from 2025."], fix: ["Device Manager > {driver} > Update driver.", "It reports a restart is required. Restart {host}."], verify: ["{driver} works on the new version."] },
    view: { now: "there's still no sound", fixedLine: "Sound's back.", retryAction: "played something", app: null },
    async fault(ctx, { device }) {
      const d = await driverRow(ctx, device.id, (x) => x.deviceClass === "AudioEndpoint");
      if (!d) return null;
      await ctx.tx.deviceDriver.update({ where: { id: d.id }, data: { version: "6.0.9400.1", previousVersion: null, driverDate: new Date("2025-08-12") } });
      await pnpEvent(ctx, device.id, d.instanceId, d.friendlyName, 411, "failed to start (Code 10), driver 6.0.9400.1.");
      return { check: `driver_ok:${d.id}`, data: { driver: d.friendlyName, driverId: d.id } };
    },
  }),
  scenario({
    on: "laptop", id: "bluetooth_device_disabled", title: "Bluetooth adapter disabled in Device Manager", category: "Drivers", subcategory: "Bluetooth", tier: "BASIC", symptom: "headset_broken",
    consoles: ["Remote Desktop Connection"], rootCause: "{driver} is disabled in Device Manager on {host} (Code 22).",
    paths: ["Remote Desktop > Device Manager > {driver}: Enable device"],
    short: "The Bluetooth option has vanished from my laptop", description: "{name} says Settings no longer has a Bluetooth toggle on {host}, and their headset can't connect.",
    voice: ["There's no Bluetooth button anymore.", "My headset works with my phone, but my laptop has no Bluetooth at all."],
    guide: { direction: "The whole toggle is gone. Check Device Manager's Bluetooth category.", tool: "rdp", affected: [{ label: "Device", value: "{driver}" }], diagnosis: ["Device Manager: {driver} is disabled (Code 22)."], fix: ["Enable {driver}."], powershell: ["Connect-Computer {host}", "Enable-PnpDevice -FriendlyName \"{driver}\""], verify: ["{driver} works and Settings shows Bluetooth."] },
    view: { now: "there's still no Bluetooth option", fixedLine: "Bluetooth's back and my headset connected.", retryAction: "looked for Bluetooth", app: null },
    async fault(ctx, { device }) {
      const d = await driverRow(ctx, device.id, (x) => x.deviceClass === "Bluetooth");
      if (!d) return null;
      await ctx.tx.deviceDriver.update({ where: { id: d.id }, data: { enabled: false } });
      return { check: `driver_ok:${d.id}`, data: { driver: d.friendlyName, driverId: d.id } };
    },
  }),
  scenario({
    on: "laptop", id: "touchpad_driver_31", title: "Touchpad driver can't load (Code 31)", category: "Drivers", subcategory: "Input", tier: "INTERMEDIATE", symptom: "touchpad_broken",
    consoles: ["Remote Desktop Connection"], rootCause: "{driver} on {host} can't load its driver (Code 31); the hardware is fine.",
    paths: ["Remote Desktop > Device Manager > {driver}: Uninstall device, then Scan for hardware changes"],
    short: "My touchpad stopped responding", description: "{name} says the touchpad on {host} doesn't work. They're using a USB mouse for now, which works.",
    voice: ["The touchpad's dead, but a USB mouse works.", "My cursor won't move with the pad."],
    guide: { direction: "Software or hardware? Device Manager tells you which: the status matters.", tool: "rdp", affected: [{ label: "Device", value: "{driver}" }], diagnosis: ["Device Manager: {driver} shows Code 31. Hardware Diagnostics shows the touchpad itself is healthy."], fix: ["Uninstall {driver}.", "Click Scan for hardware changes to reinstall it."], verify: ["{driver} works."], note: "No parts are needed: Hardware Diagnostics passes for this touchpad." },
    view: { now: "the touchpad's still dead", fixedLine: "The touchpad works again.", retryAction: "tried the touchpad", app: null },
    async fault(ctx, { device }) {
      const d = await driverRow(ctx, device.id, (x) => x.deviceClass === "Mouse");
      if (!d) return null;
      await ctx.tx.deviceDriver.update({ where: { id: d.id }, data: { problemCode: 31 } });
      await pnpEvent(ctx, device.id, d.instanceId, d.friendlyName, 411, "failed to load (Code 31).");
      return { check: `driver_ok:${d.id}`, data: { driver: d.friendlyName, driverId: d.id } };
    },
  }),
];

export const EXPANDED_SCENARIOS: ScenarioDefinition[] = [...IDENTITY, ...M365, ...WINDOWS, ...INTUNE, ...NETWORK, ...PRINT_GPO, ...SECURITY_SERVICES, ...DRIVERS];
