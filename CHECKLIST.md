# Development Checklist — mapped to the original 22-section specification

Status legend: ✅ Implemented & verified · 🟡 Partially implemented · ⬜ Not started

> **Spring Boot migration (2026-12-02).** The simulator now runs on the Spring Boot + PostgreSQL backend by default;
> every item below was ported and checked for identical behaviour against the legacy backend (parity suites). The
> hosted-platform requirements (accounts, isolated environments, snapshots, deployment) are tracked item by item in
> [`docs/migration/03-FEATURE-AUDIT.md`](docs/migration/03-FEATURE-AUDIT.md). The test counts quoted in this file's
> older sections are historical; current results are in `CHANGELOG.md`.

Last verified: all items below were checked against the actual running codebase, the
seeded SQLite database, `npm test` (71/71 passing), and `npm run build` (clean) across
sixteen development sessions spanning Phases 1–7 plus post-Phase-7 continuation work.
Nothing here is aspirational — if it says ✅, it was exercised against real data through
the real API (or an automated test), not assumed. See `CHANGELOG.md` for the
session-by-session narrative.

---

## 1. Project Overview

- ✅ **Functional simulation, not static mockups** — this principle is upheld throughout
  Phases 1–2: every implemented button performs a real, persisted database mutation.
  Every *unimplemented* button opens a window that honestly states "not implemented yet
  — Phase N" (see `src/components/desktop/NotImplemented.tsx` and `appRegistry.tsx`) —
  there are no fake success toasts or disconnected forms anywhere in the codebase.
- ✅ Fictional org only — `corp.northstar.test` (the pre-rebrand default used another `.test` domain), no real tenant/API
  dependencies.

## 2. Technology Stack

- ✅ Frontend: React 19 + TypeScript + Tailwind CSS v4
- ✅ Framework: Next.js 16 (App Router)
- ✅ Backend (default, since the 2026-12-02 migration): Spring Boot 4.2 on Java 21 (`backend/`)
- ✅ **Database: PostgreSQL 17** for the default application. `npm run setup` and
  `docker-compose.yml` run it in Docker; Flyway owns the schema
  (`backend/src/main/resources/db/migration/`), with one isolated environment per trainee
  (composite keys, scoped queries, row-level security). The backend's integration tests
  start their own PostgreSQL 17 through Testcontainers.
- ✅ **SQLite remains in use for the legacy backend and some tooling only**: the legacy
  Next.js Route Handlers (`src/app/api/**`, Prisma 6.19.3 ORM, `prisma/dev.db`, selected
  with `MRTA_BACKEND=legacy` for rollback); `npm test`, which runs the legacy service tests
  on a throwaway SQLite database; the baseline build, which seeds a throwaway SQLite
  database that `npm run setup` then imports into PostgreSQL; and the legacy organization
  migration tools (`org:migrate` / `org:restore`). Prisma is never pointed at PostgreSQL.
  (Until the migration, SQLite was the only database; the sections below describe that
  legacy implementation where they name Prisma or SQLite.)
- 🟡 UI: Tailwind + Lucide icons implemented. shadcn/ui components were **not** adopted —
  hand-rolled Tailwind components were used instead for speed; functionally equivalent,
  but no shadcn primitives are in the tree.
- ✅ State management: Zustand (`src/store/windowStore.ts`, `toastStore.ts`)
- ✅ Desktop interface: custom Windows-11-inspired window manager (`src/components/desktop`)
- ✅ Terminal: xterm.js (`src/components/apps/terminal/`, section 10)
- ✅ Authentication: platform accounts with sessions stored in PostgreSQL (Spring Session
  JDBC), then the simulated organization's login; the legacy backend has only the local
  simulated administrator login (bcrypt + signed JWT session)
- ✅ Docker Compose: the default way to run the application (PostgreSQL, backend,
  frontend); `deploy/compose.prod.yml` for production
- ✅ No paid APIs/subscriptions required

## 3. Windows 11 Desktop Simulation

**Desktop chrome:**
- ✅ Centered-style taskbar with live running-app indicators
- ✅ Start menu (pinned apps grid, sign-out, role indicator) — every item launches its
  app (fixed: the desktop root's mousedown handler used to close the menu before an
  item's click fired, so Start menu items did nothing), closes after launching, and the
  Start button now toggles closed as well as open
- ✅ App search — functional Windows-style search at the top of the Start menu (the
  taskbar search box opens it): case-insensitive partial matching over titles plus
  aliases from the shared catalog (`aduc`, `tickets`, `devices`, `kb`, `rdp`, …), ranked
  results with icons, ↑/↓ + Enter, click to launch, empty state, resets on reopen.
  File search is not modeled (apps only)
- ✅ Desktop icons arranged top-to-bottom and wrapped into new columns to the right
  when the next icon wouldn't fit above the taskbar; recomputed on window resize
  (`desktopIconLayout.ts`) — verified in headless Chrome at 1440×900 down to 800×480
- ✅ One shared app registry (`appCatalog.ts` + `appRegistry.tsx`) and one launch
  handler (`launchApp()`) used by desktop icons, Start menu, search, and ticket hints
- ✅ System tray flyouts — Network (real round trip to the simulator server, links to
  Settings / Network Administration), Volume (new-ticket chime level, persisted per
  browser), both close on outside click/Escape (`TrayFlyouts.tsx`; browser-verified)
- ✅ Notification center — the clock opens every notification from this session
  (ticket arrivals, auto-resolve/close, action results) with an unread badge and Clear all
- ✅ Clock (live-updating, 15s tick)
- ✅ Calendar flyout — month calendar with today highlighted and month navigation
- ✅ Settings app — Windows 11-style, inside each Remote Desktop session (see section 9): System (specs, rename,
  restart), Printers & scanners (troubleshooter, cancel all documents), Network &
  internet (adapters, DHCP/static IPv4 with validation and conflict check, DNS), Apps
  (installed apps, uninstall, Company Portal install with license and group enforcement),
  Accounts (change own password, join/leave domain, local users), Privacy & security
  (Defender, firewall and rules, BitLocker), Windows Update. Working "Find a setting"
  search. Every control calls the same services as Intune/RDP/PowerShell
  (`src/components/apps/settings/`; 24 browser checks)
- ✅ Task Manager — Remote Desktop tab: processes derived from the device's running
  services and installed apps; End task on a service process stops that service (event
  7034), critical processes refused, ended apps return on restart; `Get-Process`,
  `tasklist`, `Stop-Process`, `taskkill /PID|/IM` (`workstationService.ts`)
- ✅ Device Manager — Remote Desktop tab
- ✅ Control Panel — covered by Settings (System, Network, Apps, Accounts, Security,
  Printers, Windows Update); there is no separate classic Control Panel window
- ✅ Computer Management — covered by the Remote Desktop session, which groups Event
  Viewer, Services, Device Manager, Disk Management, Task Manager, firewall and network
  for one device; local users and groups are in Settings > Accounts and PowerShell
- ✅ Event Viewer — Remote Desktop tab, real `EventLogEntry` rows (Windows Update, Service
  Control Manager and fault events are written by the actions that cause them)
- ✅ Services console — Remote Desktop tab (start/stop), plus Settings > Windows Security
- ✅ Disk Management — Remote Desktop tab: disk 0 and EFI/C:/Recovery volumes from the
  device's storage size, free space, BitLocker state with "Turn on BitLocker"
- ✅ Registry Editor — Remote Desktop > Registry Editor (`registryService.ts`, `RegistryValue`
  model): HKLM per device with key navigation, address bar, Modify/New/Delete. Values are
  wired to real state, not decorative: `Services\<svc>\Start` is the service's startup
  type, `Tcpip\Parameters\NameServer` is the DNS servers, `USBSTOR\Start=4` blocks USB
  storage (card reader Code 39); values owned elsewhere (ComputerName, OS version) are
  read-only and say where to change them; HKCU is refused as not modeled. Same data via
  `reg query|add|delete` and `Get-/Set-/New-/Remove-ItemProperty`. Scenario "USB storage
  blocked". Verified by tests and a browser run (13/13)
- ✅ Windows Security — Settings > Privacy & security
- ✅ Command Prompt / PowerShell — xterm.js terminal (section 10)
- ✅ Remote Desktop Connection
- ✅ Network Connections — Remote Desktop tab and Settings > Network & internet
- ✅ Windows Update — real simulation (`DeviceUpdate`, `windowsUpdateService.ts`): scans
  need the device online, `wuauserv` running and updates not paused; scans set
  `lastUpdateCheck` (read by Intune compliance); cumulative updates supersede older ones;
  restart-required installs finish on restart; the optional feature update moves the device
  to 24H2; event log entries; `Get-WindowsUpdate`/`Install-WindowsUpdate`/`Get-HotFix`;
  ticket scenario "Windows Update not installing" (`updates_installed` check)
- ✅ Printers & Scanners — Settings > Bluetooth & devices, plus Printer Management
- ✅ Installed Applications list — Settings > Apps and Intune device detail
- ✅ File Explorer — Remote Desktop tab, as the device's primary user: \\NST-FS01 shares
  open or show "Windows cannot access" per real effective share/NTFS access; GPO drive
  maps (e.g. F: for Finance) appear under This PC; `net use` matches

**Window behavior:**
- ✅ Dragging (titlebar mousedown/move)
- ✅ Resizing (bottom-right handle)
- ✅ Minimizing (title-bar button) — minimized windows stay mounted but hidden, so the
  app keeps its page, selection, search, filters, tabs, scroll and unsaved input
- ✅ Maximizing (double-click titlebar or button, restores previous bounds)
- ✅ Every app opens **maximized** by default (fills the desktop above the taskbar);
  Restore returns to a sensible size/position clamped to the viewport; single-instance
  apps re-launched from any entry point focus/un-minimize the existing window
- ✅ Snapping (drag to a screen edge for a live preview, release to snap — see section 17)
- ✅ Multiple simultaneous windows with independent z-order
- ✅ Context menus (right-click) — real actions reusing exact existing service calls
  (see section 17)
- 🟡 Keyboard shortcuts — Escape closes the Start Menu / focused window (see section 17)
- ✅ Taskbar application indicators — one click always focuses/restores (never minimizes)

**Simulated system administration (computer names, domain join, adapters, static
IP/DNS, services, software install/uninstall, event logs, local users/groups, firewall
rules, printers/drivers, Windows Update, restart/shutdown, driver diagnosis):**
- ✅ Adapters (enable/disable), static IP/DNS, services (start/stop/restart), event
  logs (read), restart — all real, reachable from both the Remote Desktop session (GUI)
  and the terminal (commands), operating on the same `Device`/`DeviceService`/
  `EventLogEntry` rows either way.
- ✅ Rename (computer name) — via Intune "Rename" action.
- ✅ Domain join/removal — real "Join Domain"/"Remove from Domain" buttons in Intune
  Device Detail (`deviceService.setDomainJoined()`). The seeded "Domain trust
  relationship failure" ticket now applies this as its real fault (`domainJoined:
  false`) with a `domain_joined:<deviceId>` resolution check in `validateResolution()`
  — rejoining the domain is the real, verified fix. Verified live and covered by a
  test.
- ✅ Software install/uninstall as an interactive action — Intune Device Detail has a
  real "Deploy app" picker and per-row Uninstall; `deviceService.deployApp()` creates
  a genuine `SoftwareInstallation` row (rejecting a duplicate install of an already-
  present app) with `status` resolved to `SUCCEEDED`/`FAILED` by the API route's
  simulated deployment latency/failure (~12%, same pattern as manual sync);
  `uninstallApp()` removes the row entirely, matching real "Apps & features." Seed
  gives every managed device a baseline set. Verified live and covered by a test.
- ✅ Local users/groups — new `LocalUser` model scoped to `Device` (see section 10 for
  the terminal commands). Every device is seeded with built-in accounts plus a
  break-glass `localadmin`. A seeded ticket ("Local admin account disabled on field
  device") with a `local_user_enabled:<deviceId>:<username>` resolution check gives
  this real stakes. Verified live and covered by a test.
- ✅ Firewall rule management — new `FirewallRule` model scoped to `Device`, distinct
  from the firewall *service* (`MpsSvc`, already modeled on `DeviceService`). Every
  device seeded with 3 realistic baseline rules; a seeded ticket requires disabling a
  specific over-broad block rule (`firewall_rule_disabled:<deviceId>:<ruleName>`
  resolution check). Reachable from both Remote Desktop's "Windows Defender Firewall"
  tab and the terminal (see section 10), same dual-surface pattern as Services.
  Verified live and covered by a test.
- ✅ Windows Update installation simulation (see the Windows Update row above).
- ✅ Restart now finishes pending update installs, relaunches ended apps, and no longer
  brings a device with every adapter disabled back online.
- ✅ Static IP / DHCP — Settings > Network & internet (`setIpConfiguration`); `ipconfig`
  shows "DHCP Enabled".
- ✅ Driver diagnosis/reinstall for non-printer devices — Remote Desktop > Device Manager
  (`driverService.ts`, `DeviceDriver` model, `src/lib/driverCatalog.ts`): display, network,
  camera, audio, Bluetooth, USB card reader, with version history and problem codes
  (10/22/39/43). Update driver goes through Windows Update (blocked while wuauserv is
  stopped), Roll Back restores the previous version, Disable/Enable (network adapters are
  the same switches as Settings/`Disable-NetAdapter`), Uninstall (+remove driver), Scan
  for hardware changes. `Get-PnpDevice`, `Enable/Disable-PnpDevice`, `pnputil`. Scenarios
  "Display driver regression (Code 43)" and "Webcam Code 10". Drivers are created lazily
  for existing databases.
- ✅ Service startup types — Services tab select, `Set-Service -StartupType`; a Disabled
  service refuses to start (error 1058). Scenario "Print Spooler disabled".

## 4. Active Directory Users and Computers

- ✅ Domain: `corp.northstar.test`, fictional org "Northstar Technologies" (before the rebrand a different
  fictional default was used; see `docs/REBRAND.md`)
- ✅ 17 Organizational Units seeded, including all of: Headquarters, Information
  Technology, Human Resources, Finance, Operations, Transportation, Customer Service,
  Network Services, Field Support, Disabled Accounts, Computers, Servers, Security
  Groups, plus Legal and Compliance, Procurement, and two nested OUs (IT/Service Desk,
  IT/Network Security) demonstrating OU hierarchy (self-relation `parentId`)
- ✅ **Search & sort** — search bar across the top of the Organizational Units tab:
  case-insensitive partial match on first/last/full name (either order), username,
  email, employee ID, job title, department, and OU name/path; scope "Entire
  directory" or "This OU"; results update as you type (debounced, stale responses
  ignored); clear button / Escape; "no users match" message. Users table sortable by
  Name (A–Z default), Username, Job title, Department, OU, and Status, ascending or
  descending; the sort persists across OU navigation and search
- **User management:**
  - ✅ Creating users (`POST /api/employees`, New Employee modal)
  - ✅ Deleting users (`DELETE /api/employees/[id]`, admin-only, blocked if open tickets
    exist — mirrors real AD practice of disabling rather than deleting active accounts)
  - ✅ Disabling/enabling accounts (syncs to Entra — verified by automated test)
  - ✅ Resetting passwords
  - ✅ Unlocking locked accounts (full flow verified end-to-end incl. ticket gate)
  - ✅ Changing group memberships — real UI in the Active Directory console's
    "Security Groups" tab (add via employee picker, remove per-row), backed by
    `groupService.ts`; duplicate-add is rejected with a clear error (tested)
  - ✅ Moving users between OUs — "Move…" control in Employee Directory's Overview tab
    and via the ADUC "Organizational Units & Computers" tree; `moveToOU()` in
    `employeeService.ts` gives it a dedicated audit message (tested)
  - ✅ Setting account expiration dates — Employee Directory/ADUC "Active Directory" tab
    (date or Never), `Set-ADAccountExpiration`/`Clear-ADAccountExpiration`; an expired
    account can't sign in (`accountPolicyService.accountStatus`); ticket scenario
    "Contractor account expired" (`account_not_expired`)
  - ✅ Viewing last logon
  - ✅ Password expiration — computed from the max password age of the GPO linked to
    the user's OU (or nearest parent); shown as "Password expires" with a "Password never
    expires" toggle; an expired password blocks sign-in; `net user` and
    `Get-ADUser -Properties PasswordExpired` show it
  - ✅ Editing employee attributes (job title, department, manager, OU, office, phone,
    employment status)
  - ✅ Viewing account properties (Overview/AD/Entra/Hardware/Tickets tabs)
  - ✅ Searching by username, name, department, employee ID (free-text search covers all)
- **Group management:**
  - ✅ Security and distribution groups modeled and seeded (25 groups)
  - ✅ Nested group memberships modeled and seeded (one real example:
    IT-SystemAdmins ⊃ IT-Helpdesk-L2 ⊃ IT-Helpdesk-L1)
  - ✅ Group CRUD UI (create group, view members, add/remove members) — Active
    Directory console's "Security Groups" tab (`GroupsPanel.tsx`), verified live and
    covered by an automated test (add → duplicate-add rejected → remove)
  - 🟡 Group membership is read and manageable, but does not yet *mechanically* gate
    anything else in the app (e.g. no feature checks membership before allowing an
    action) — purely administrative, matching real ADUC's own scope
- **Computer management:**
  - ✅ Domain-joined computer objects (`Device`) with hostname, OS, domain membership,
    assigned employee, last logon, IP, status, OU — all seeded (144 devices), browsable
    per-OU in the ADUC console's tree view (`GET /api/devices?organizationalUnitId=`)
  - 🟡 Group Policy *assignment* is linked and visible at the OU level (GPO→OU, with a
    working `gpupdate /force` simulation); there is still no dedicated per-computer
    "Computer Management" console (Device Manager/Services/Event Viewer scoped to one
    machine) — that's Phase 4/5 (Remote Desktop + terminal)
- **Group Policy:**
  - ✅ 5 GPOs seeded (password policy, desktop restrictions, drive mapping, printer
    deployment, Windows Update ring) each linked to real OUs via `GPOLink`
  - ✅ Group Policy Management Console UI (`GroupPolicyPanel.tsx`): list GPOs, view/
    link/unlink OUs, pretty-printed settings viewer, create new GPO. Backed by
    `gpoService.ts`; link/unlink/create all tested
  - ✅ `gpupdate /force` simulation — real endpoint (`POST /api/ous/[id]/gpupdate`)
    that reads the actual `GPOLink` rows for that OU (and its parent) and returns which
    GPOs genuinely apply; verified live (Finance OU correctly shows both the domain-wide
    password policy and its own drive-mapping GPO) and covered by a test proving a GPO
    appears in the report immediately after linking and disappears after unlinking.
    Honest limitation: this is a read-only report, like real `gpresult` — it does not
    yet drive other simulated state (e.g. it won't actually map a drive on a device,
    since no terminal/filesystem engine exists yet). `gpresult /r` as a terminal command
    is still pending the terminal itself (Phase 5).

## 5. Microsoft Entra ID

- ✅ **Dedicated Entra Admin Center UI now exists** (`EntraIdApp.tsx`, 3 tabs: Users,
  Sign-in Logs, Security). Users tab reuses the same `EmployeeDetail` component as the
  Employee Directory (so every action below is available there too, not duplicated).
- ✅ Devices — Entra device objects (join type, owner, MDM, compliance), enable/disable; a
  disabled object fails "require compliant device" Conditional Access; ticket scenario
  "Entra device object disabled" (`entra_device_enabled`)
- ✅ Roles and administrators — 9 built-in roles (`src/lib/entraRoles.ts`), seeded holders,
  assign/remove (simulator ADMIN only); privileged roles require an enabled,
  MFA-registered account; the last Global Administrator can't be removed
- ✅ Enterprise applications — 6 SSO apps (`EnterpriseApp`), assignment required/not,
  user or group assignment (nested groups count), enable/disable, compliant-device
  requirement; **What If** evaluates a sign-in for user+app+device against account,
  Conditional Access, MFA, assignment and device state, and notes that AD accountExpires
  and lockout aren't evaluated in the cloud (Entra Connect doesn't sync them)
- ✅ Sign-in logs — dedicated browsable/filterable UI (`SignInLogsPanel.tsx`,
  `GET /api/sign-in-logs` with result/employee/text filters), not just a read-only list
  buried in employee detail anymore
- 🟡 Audit logs (Entra-specific) — the app still has one unified `AuditEvent` log (real,
  working, covers all app actions) rather than a separate Entra-flavored audit view;
  every Entra action below writes a clearly-labeled entry to it
  (`ENTRA_MANUAL_SYNC`, `MFA_REGISTRATION_REQUIRED`, `CONDITIONAL_ACCESS_BLOCK`, etc.)
- ✅ Conditional Access — real block/unblock action (`setSignInBlocked()`,
  `entraSignInBlocked` field), with a dedicated "Security" triage tab listing every
  currently-blocked employee; tested
- ✅ Authentication methods / MFA — real "Require MFA Re-registration" /
  "Mark MFA Registered" actions (`setMfaRegistered()`), surfaced in both the Employee
  Directory's Entra tab and the Entra app's Security triage tab; tested
- ✅ Hybrid identity synchronization — **real, working, explicit, tested**: AD is the
  source of authority for enabled/disabled state; this is enforced in
  `employeeService.ts`'s `syncToEntra()` and is the subject of a dedicated automated
  test proving lockout does **not** propagate to Entra while enable/disable does — this
  directly satisfies the spec's "do not assume every attribute syncs bidirectionally"
  requirement
- ✅ Manual "Sync now" — real action (`manualEntraSync()`) in the Employee Directory/
  Entra ID Entra tab, verified to bump `entraLastSync` and re-pull AD's enabled state;
  tested
- 🟡 Sync delays/failures — the sync (manual or implicit) is still synchronous and
  always succeeds; no simulated delay or failure injection exists yet (flagged as a
  deliberate Phase 7 nice-to-have, not a current gap in core functionality)
- **Functionality list** (reset passwords / revoke sessions / require MFA / disable
  accounts / assign admin roles / manage group memberships / investigate failed sign-ins
  / review suspicious logins / manage device registration):
  - ✅ Reset passwords, disable accounts, require MFA re-registration, block/unblock
    sign-in (Conditional Access), manage group memberships — all real, via Employee
    Directory and/or the Entra ID / Active Directory apps
  - ✅ Revoke sessions (Entra ID tab; `entraSessionsRevokedAt`), assign admin roles,
    manage device registration — all real; ticket scenario "Suspicious sign-in —
    possible compromised account" needs **both** a password reset and a session revoke
    after the ticket opened
  - 🟡 Investigate failed sign-ins / suspicious logins — now has a real, filterable
    sign-in log browser; still no one-click "this looks suspicious" triage action beyond
    manually reviewing the list and then blocking sign-in from the employee's record

## 6. Microsoft Intune Admin Center

- ✅ **Intune Admin Center UI now exists** (`IntuneApp.tsx`, 2 tabs: Devices,
  Configuration Policies). Device inventory is fully real (every field the spec lists:
  manufacturer/model via linked `Asset`, enrollment date, last check-in, compliance,
  OS/version, storage, RAM, CPU, encryption, BitLocker key, network info), sortable/
  filterable by compliance status, with a full detail drill-in.
- ✅ Device actions — all real, in `src/server/services/deviceService.ts`, wired to UI
  buttons on the device detail page: **Sync** (re-evaluates real compliance — see
  below), **Restart**, **Rename** (duplicate-hostname rejected), **Retire** (unenrolls +
  unassigns), **Wipe** (removes installed apps, resets state, rotates BitLocker key),
  **Delete** (admin-only, blocked while an open ticket references the device),
  **Reset Passcode** (ephemeral, like a real password reset — never stored),
  **Rotate BitLocker Key**. All covered by an automated test (rename/retire/wipe/
  delete-guard) and verified live.
- ✅ **Enable BitLocker** — Intune device action (shown while encryption is off) and the
  `Enable-BitLocker` / `Get-BitLockerVolume` cmdlets; re-enables drive encryption without
  a destructive Wipe, so the encryption compliance fault has a realistic fix (Sync then
  re-evaluates compliance)
- ✅ Deployment states (Succeeded/Failed modeled and reachable; Pending/In Progress/Not
  Applicable exist on the enum but aren't separately surfaced) — a real "Deploy app"
  picker in the device detail view initiates a new deployment (`deployApp()`), with
  simulated latency/failure deciding the terminal status, not just a view of
  pre-seeded status.
- ✅ **Configuration and compliance policies now have a real evaluation engine** — this
  was the single most important Phase 4 deliverable. `evaluateDeviceCompliance()` in
  `deviceService.ts` determines which policies actually apply to a device (by matching
  `ConfigurationPolicy.assignedGroup` against the device's assigned employee's real
  group memberships, or "All-Employees" for org-wide policies), evaluates each one
  against real device/service state (BitLocker → `encryptionEnabled`; Defender/
  Firewall → the `WinDefend`/`MpsSvc` `DeviceService` rows; Windows Update →
  `lastUpdateCheck` freshness; Device Compliance → a composite of the above), and
  returns a full reasoned breakdown — not just a verdict. The seed script now computes
  every device's `complianceStatus` through this *same* engine rather than hand-labeling
  it, so seeded compliance states are provably consistent with real device state.
  **Verified live, directly satisfying Acceptance Test 7**: edited the seeded BitLocker
  policy's `requireEncryption` from `true` to `false`, re-synced the noncompliant test
  device, and watched that specific check flip to compliant — while the independent
  "Device Compliance" policy (which also requires encryption) correctly kept the
  overall device NONCOMPLIANT until it was edited too, proving each policy really is
  evaluated independently rather than one global flag. A `PoliciesPanel.tsx` tab lets an
  admin create and edit policies directly (satisfies spec section 6's "allow me to
  create policies" requirement). Also covered by an automated test.
- ✅ (was 🟡) `SECURITY_BASELINE` now checks BitLocker, Defender, firewall and cumulative
  updates more than 30 days overdue; `APP_INSTALL` checks the configured app is installed;
  `PASSWORD` (mobile passcode) is reported not applicable on Windows PCs.

## 7. Enterprise Ticketing System

- ✅ All required ticket fields present: number (`INC0001001`/`REQ0001001` format),
  short/detailed description, category, subcategory, priority, impact, urgency,
  status, assigned technician, assignment group, requesting employee, affected
  device/asset, location, creation date, SLA deadline, work notes, resolution notes,
  attachments, activity history
- ✅ Attachments — `TicketAttachment` (stored with the ticket), Ticket Detail > Attach file /
  download / remove; 2 MB limit; images, PDF, text/log/CSV/JSON, Office documents, ZIP;
  the type comes from the extension, never the browser's claim; always served as a
  download with `nosniff` and a sandbox CSP; activity + audit entries
  (`attachmentService.ts`; unit test + 6 browser checks)
- ✅ **Two-way conversations with simulated requesters** (`employeeConversationService.ts`,
  `src/server/services/employeeChat/`). Service Desk > ticket > "Conversation with …":
  the technician types freely (no canned buttons); the requester answers after a
  realistic delay (Easy 3–10 s, Medium 5–20 s, Hard 10–45 s — configurable per difficulty
  in Admin Control Panel > Incoming Tickets), with a typing indicator, chat bubbles,
  roles and timestamps. Replies come from a free rule-based engine that reads the
  ticket's scenario data and the **live** database: the exact app, device, share path,
  printer, visible error text, sign-in experience, effective share access, network state,
  when it started, who else is affected. Employees describe what they can see, never AD
  groups, Intune or root causes; they answer every question in a message, ask for
  clarification when they don't understand, and only confirm a fix the state shows. Five
  stable personas (detailed, brief, nontechnical, frustrated, cooperative) change wording
  and willingness to do technical steps (e.g. running `ipconfig`). "Please restart"
  performs a real `restartDevice()` and a follow-up message reports the result. Replies
  are scheduled server-side (`EmployeeReply`, unique pending key → no duplicates;
  claimed conditionally), survive app switches, refreshes and restarts, are held while a
  session is paused and cancelled when it ends. Optional "Set to Pending User while
  waiting"; a reply moves Pending User back to In Progress (never touches
  Resolved/Closed); the resolution validator alone resolves tickets and the 60-second
  closure is unchanged. Desktop toast on each reply; activity history records it.
  Built behind a `ReplyGenerator` interface (`generator.ts`) with reply validation, so a
  language model can be added later; none is required or used. Verified by 16 tests
  (lockout, password reset, software, shared drive, Outlook, printer, network, hardware,
  personas, timing, duplicates, statuses, auto-close, end/pause) and 16 browser checks
- ✅ Full workflow: Open → Assigned → In Progress → Pending User/Vendor → Resolved →
  Closed → Reopened, enforced via the status dropdown and `changeStatus()` service fn —
  and for every automated ticket, **Resolved and Closed happen automatically** (see the
  "Help desk simulation" section below)
- ✅ Queue filters and sort: default = everything except Closed; Closed/All/Archived;
  status, priority, category, requester, technician (incl. unassigned), session;
  search by number, description, category or requester. One shared comparator
  (`src/lib/ticketOrdering.ts`) orders backend and frontend identically
- ✅ **Restart Simulation** (Service Desk header, admin-only; technicians see it
  disabled, and the API returns 403 + audit entry): confirmation with an explicit
  acknowledgement; ends the running session (results frozen), **archives** every
  unresolved ticket with a reason (nothing is deleted), repairs every fault back to the
  org baseline in one transaction, recomputes compliance, and starts a new session with
  a fresh batch. Employees, devices, assets, KB, groups/OUs/policies and operators are
  preserved (verified by id-set comparison in tests)
- ✅ **Ticket hints** — collapsed "Hints" panel on every ticket with three progressive
  levels (direction → root cause/affected/tool/diagnosis → fix, PowerShell, verify, KB
  link), generated from the ticket's scenario, its own `resolutionCheck` and live
  state, naming the real user/hostname/service/rule/printer/app/share. Levels are
  revealed server-side in order and recorded (`HintReveal`) for session statistics. "Open <tool>" launches the console; KB links
  open the article or link it to the ticket. Tested: every hint's PowerShell is a
  supported command, and following the hint's commands actually satisfies the check
- 🟡 Dashboards — open-ticket count and SLA-breach count shown in the Service Desk
  header; no dedicated analytics dashboard (avg resolution time, volume trends,
  per-technician performance) yet
- 🟡 **Example ticket scenarios from the spec** — 24 generated scenario types plus 13
  active seeded tickets, each tied to a genuine, automatically verifiable condition
  (locked/disabled account, password reset, Entra sign-in block, adapter/DNS faults,
  stopped spooler/services, noncompliance, failed hardware, offline printer, broken
  domain trust, local admin, firewall rule, BitLocker key rotation, software installs
  incl. licensed/approval/failed deployments, shared-drive access incl. deny). The MFA
  registration, Outlook prompt loop, missing-from-Intune, corrupt-profile and
  onboarding examples were **removed** from the seed because they had no verifiable
  fault; they'd need new modeled state before coming back
- ✅ **"Resolve" is not a rubber stamp — this was treated as the single most important
  requirement in the spec and is fully implemented and tested.** `Ticket.resolutionCheck`
  encodes a validator (`src/server/services/resolutionValidator.ts`: 16 kinds, plus
  composite `a && b`); attempting to move to RESOLVED re-evaluates the real underlying state server-side and rejects the
  transition with a specific reason if the real problem isn't fixed. Proven live in this
  session's transcript (locked account → failed resolve attempt → unlock → resolve
  succeeds) and covered by an automated test.
- ✅ "New Ticket" button inside the Service Desk app UI (`NewTicketModal.tsx`) —
  creates real tickets via `POST /api/tickets` with a live employee-search picker
- ✅ **Realistic tickets arrive on their own** — server-side and adaptive; see the
  "Help desk simulation" section below

## 7a. Help desk simulation: scenarios, lifecycle, workload, sessions (session-16 spec)

Each item verified by `tests/tickets-and-sessions.test.ts` (30 tests) unless noted;
the UI flows were also exercised in headless Chrome against the production build.

- ✅ **Valid tickets only.** Central scenario registry (`src/server/scenarios/`, 24
  definitions with tier, consoles, root cause, resolution paths). Fault + ticket are
  created in one transaction and the check is validated inside it (already-passing →
  rolled back). Every scenario is proven solvable through real service functions, and
  every listed resolution path is recognized. "No automated resolution check" never
  appears on a generated ticket (only on technician-created manual tickets)
- ✅ **Integrity migration** — legacy tickets get scenario metadata; invalid generated
  tickets are archived with a reason, never deleted or falsified
- ✅ **Software installs** — employee, own computer, exact catalog app + version,
  Intune availability, license/approval; wrong app, wrong device or failed deployment
  don't count; licensed/approval apps fail with a reason until the requirement is met.
  License assign/remove UI in Employee Directory > Entra ID
- ✅ **Shared drives** — UNC path, level, approved group, current vs. expected access;
  effective access over direct + nested groups, share ∩ NTFS, DENY wins; unrelated
  groups and excessive access don't count. Network Administration > File Shares tab
- ✅ **Hints** — scenario-specific 3 levels, same resource ids as the validator,
  revealed and counted server-side
- ✅ **Queue** default/Closed/All/Archived + filters + shared sort order
- ✅ **Adaptive server-side arrivals** — persisted `nextArrivalAt`, backlog-aware,
  capped, no duplicate scenarios/targets, nothing while paused or ended, deterministic
  per session seed
- ✅ **Workload picker** after sign-in (Easy/Medium/Hard, spec default table),
  per-difficulty settings in Admin Control Panel, difficulty changes scenario tiers
- ✅ **App state preserved** across minimize/switching (windows stay mounted) — unit
  test + headless-Chrome check that ADUC keeps its selected employee
- ✅ **One-click taskbar** focus/restore; never minimizes
- ✅ **End Session** + results dashboard (score/grade, cards, charts, breakdown,
  achievements from data, history comparison, return to sign-in)
- ✅ **Results pages scroll** — fixed at the root: `body` no longer has `overflow: hidden`
  for every page; only the simulated desktop (`.mrta-desktop-shell`) locks document
  scrolling. Session results, details, history, the portal and login now use normal
  document scrolling (wheel, trackpad, touch, Page Up/Down, Space, Home/End — no focus
  needed; visible scrollbar). Browser-verified at 1440×900, 1152×720, 960×600 and 800×560
  (≈100 %/125 %/150 % zoom and a small window): top-to-bottom, last element visible, no
  horizontal overflow, Return to sign in works, the desktop itself stays locked
- ✅ **Session lifecycle** CREATED/ACTIVE/PAUSED/ENDED, one active at a time, history
  never erased
- ✅ **Automatic Resolved → Closed** (60 s persisted timer, reopen on recurrence,
  idempotent, triggered after any API mutation + 5 s heartbeat, survives restarts —
  tested by closing from a separate process)
- 🟡 Score calibration (capacity per hour, target times, weights) is a reasonable first
  pass, not tuned against real play data; sessions under 10 active minutes are not graded

## 8. Employee Directory and Asset Management

- ✅ 156 fictional employees (spec required 150+) — each has full name, employee ID,
  job title, department, manager (self-relation hierarchy), email, username, office
  location, phone extension, employment status, AD account state, Entra account state,
  assigned hardware, assigned software licenses, ticket history — all real and queryable
- ✅ 249 hardware assets (spec required 200+) across HP/Dell/Lenovo/Microsoft/Apple-style
  realistic models: laptops, desktops, monitors, docking stations, mobile devices,
  scanners, switches, access points
- ✅ Per-asset: asset tag, serial number, manufacturer, model, category, purchase date,
  warranty expiration, location, assigned employee, status, maintenance history model
  (`AssetMaintenanceEvent`, schema+relations exist), related tickets, Intune
  enrollment (via linked `Device`), AD computer object (via linked `Device`)
- ✅ Check-in / check-out / transfer / retirement / repair **UI** — `AssetManagementApp`
  + `AssetDetail` (list with category/status filters + search, detail view with
  maintenance history, related tickets, and all five lifecycle actions). Backed by
  `src/server/services/assetService.ts`, every action writes an `AssetMaintenanceEvent`
  row and an `AuditEvent`. Verified live end-to-end (checked out a spare laptop to an
  employee, confirmed `Asset.assignedEmployeeId`/`status` updated for real) and covered
  by an automated test.
- ✅ Employee Directory UI is complete and real: search, create, disable/enable/
  unlock/reset-password, tabbed detail view (Overview/AD/Entra/Hardware/Tickets)

## 9. Remote Desktop and Computer Troubleshooting

- ✅ Each session is a Windows desktop: remote Start menu, taskbar and windows (open, close,
  minimize, maximize, move, resize); apps keep their place while switching
- ✅ Windows Settings runs inside the session, scoped to that device (one reusable app):
  System, Display, Storage, Troubleshoot, Bluetooth & devices, Network, Apps, Accounts,
  Privacy & security, Windows Update; no main-desktop Settings app
- ✅ Connect from Intune device details; handles Remote Desktop closed, minimized, already
  on this computer, or connected elsewhere (confirm first, no silent discard)
- ✅ Connection check from real state: unsupported, retired, permissions, network path,
  offline, Remote Desktop off, firewall rule on 3389; lost connections detected in session
- ✅ Audited out-of-band console for device-side faults, so offline tickets stay solvable
- ✅ Connects, refusals and disconnects in the audit log
- 🟡 Browser reload ends a session without a disconnect audit record, because session state
  lives in the browser
- 🟡 "Restart now" inside a session completes instantly and doesn't drop the connection

- ✅ **Remote Desktop Connection app now exists** (`RemoteDesktopApp.tsx`): a
  connection dialog (`DevicePicker.tsx`, searches by hostname) leads into a
  `RemoteSession.tsx` with a distinct blue "remote session" header explicitly labeled
  with the employee's name and "this is NOT your admin desktop" — satisfying the
  spec's requirement to distinguish the admin's own workstation from the employee's.
- ✅ Each simulated machine has independent, real, mutable state reachable from this
  session — not shared globals: **Network Connections** tab (view IP/MAC, edit DNS
  servers, run a simulated `Test-NetConnection`/`nslookup` check against the real
  corporate-DNS constant), **Device Manager** tab (CPU/RAM/storage, enable/disable the
  Ethernet and Wi-Fi adapters individually), **Services** tab (start/stop any Windows
  service on that specific device, e.g. the Print Spooler), **Event Viewer** tab (that
  device's real `EventLogEntry` rows).
- ✅ **This closes Acceptance Tests 4 and 5 end-to-end**, verified both live (curl
  walkthrough: disabled→re-enabled a network adapter and watched the ticket's
  `device_online:` check flip and the ticket resolve; restarted a stopped Print Spooler
  and watched the `service_running:` check flip and the ticket resolve) and via two new
  automated tests.
- 🟡 Honest limitation: there's no Control Panel/Settings-style chrome around these
  tools yet (they're presented as flat tabs, not full Windows applet windows) — visually
  simpler than real Windows, but the underlying actions are genuinely functional.

## 10. PowerShell and Command Prompt

- ✅ **A real terminal now exists** (`TerminalApp.tsx`, xterm.js-backed, one instance
  each for the "PowerShell" and "Command Prompt" desktop apps) wired to a genuine
  command parser (`src/server/services/commandService.ts`) — not a decorative text
  box. Every command that mutates state calls the exact same service function the
  graphical consoles use (e.g. `Unlock-ADAccount` calls `unlockAdAccount()`), so there
  is only one source of truth for what a given action actually does.
- ✅ **Every command the spec lists is implemented**: `ipconfig /all`/`/release`/
  `/renew`/`/flushdns`, `ping`, `tracert`, `nslookup`, `hostname`, `whoami`,
  `systeminfo`, `gpupdate /force`, `gpresult /r`, `net user`/`net localgroup`/`net use`,
  `netstat -ano`, `tasklist`, `taskkill`, `sfc /scannow`,
  `DISM /Online /Cleanup-Image /RestoreHealth`, `Get-Service`/`Start-Service`/
  `Stop-Service`/`Restart-Service`, `Get-Process`, `Get-NetAdapter`/`Enable-NetAdapter`/
  `Disable-NetAdapter`, `Get-NetIPConfiguration`, `Get-ComputerInfo`, `Get-EventLog`/
  `Get-WinEvent`, `Get-ADUser`, `Set-ADUser`, `Unlock-ADAccount`, `Disable-ADAccount`/
  `Enable-ADAccount`, `Get-ADGroup`, `Get-ADGroupMember`, `Add-ADGroupMember`/
  `Remove-ADGroupMember`, `Get-MgUser`, `Get-MgDevice`, `Get-LocalUser`, `Get-Printer`,
  `Get-PrintJob`, `Restart-Computer`, `Test-Connection`, `Test-NetConnection`.
- ✅ **Meaningful, not hardcoded, behavior** — exactly matching the spec's own example:
  `Get-ADUser -Identity jsmith -Properties LockedOut` returns the real lockout status;
  running `Unlock-ADAccount -Identity jsmith` then re-running the first command shows
  the updated state. Verified live and covered by an automated test using the spec's
  exact scenario.
- ✅ Device-scoped commands (services, adapters, IP config, event log) require a
  `Connect-Computer <hostname>` first (a simulator convenience standing in for
  `Enter-PSSession`/`-ComputerName`) — this is checked and gives a clear, honest error
  if omitted, rather than silently guessing a machine.
- ✅ `Get-LocalUser`, `Enable-LocalUser`/`Disable-LocalUser`, and
  `net localgroup administrators [<user> /add|/delete]` now operate on real
  `LocalUser` rows (`localUserService.ts`) instead of returning an honest
  "not modeled" message — `net localgroup <other group>` still does, since only the
  built-in Administrators group is modeled.
- ✅ `Get-NetFirewallRule`, `Enable-NetFirewallRule`/`Disable-NetFirewallRule`, and
  `New-NetFirewallRule` operate on real `FirewallRule` rows (`firewallService.ts`),
  same dual-surface pattern (also reachable from Remote Desktop's firewall tab) as
  `Get-Service`/`Start-Service`/`Stop-Service`.
- ✅ `Get-Process`/`tasklist`/`Stop-Process`/`taskkill` operate on the derived process
  list (see section 3); `netstat` is built from the device's enabled inbound Allow rules,
  DNS servers and accessible mapped drives; `net use` lists GPO drive maps with real
  access; `Get-WindowsUpdate`/`Install-WindowsUpdate`/`Get-HotFix`;
  `Set-ADAccountExpiration`/`Clear-ADAccountExpiration`. `/FLAG`-style arguments parse.
- ✅ `sfc` and `DISM` are modeled (`systemIntegrityService.ts`; `Device.systemFilesCorrupt`
  / `componentStoreCorrupt`): `sfc /verifyonly|/scannow`, `DISM /Online /Cleanup-Image
  /CheckHealth|/ScanHealth|/RestoreHealth`. SFC can't repair files while the component
  store is corrupt; RestoreHealth needs the device online (else 0x800f081f); a corrupt
  store makes cumulative updates fail with 0x800f081f. Scenario "System file corruption".
- **This closes Acceptance Test 6** — verified live and by automated test.

## 11. Enterprise Network Simulator

- ✅ Data model and seed data are real: 20 `NetworkResource` rows — 2 domain
  controllers, 2 DNS servers, 1 DHCP server, 2 file servers, 1 print server, 2 app
  servers, 4 switches, 2 routers, 3 access points, 1 VPN gateway, with real
  IP/subnet/VLAN assignments
- ✅ **Network Administration console** (`NetworkAdminApp.tsx`): browses the full
  inventory grouped by type, and lets an admin toggle a resource's status
  (admin-gated — verified a technician is denied with 403) to simulate an outage —
  real fault injection at runtime, not just via re-seeding.
- ✅ `ping`, `nslookup`, `tracert`, and `Test-NetConnection`/`Test-Connection` in the
  terminal **actually consult this inventory** (and the target device's own state) —
  e.g. `nslookup NST-FS01` fails realistically with "Non-existent domain" when the
  target device's configured DNS servers aren't the corporate ones, and succeeds once
  they're corrected; `ping`/`Test-NetConnection` against a toggled-offline
  `NetworkResource` fails with the resource's real status as the reason.
- ✅ The incorrect-DNS-server fault scenario (section 11's example list) is fully
  closeable end-to-end: diagnosed via `nslookup`/`Get-NetIPConfiguration` in the
  terminal, fixed via the Remote Desktop Network Connections tab, re-verified via
  `nslookup` — all against real state.
- 🟡 Honest gap found during testing: seeded `Device` rows live in the `Computers` OU,
  which most seeded GPOs are *not* linked to (they're linked to department OUs
  instead) — so `gpupdate /force` on a real computer often correctly reports "no GPOs
  linked" even though department-level policies exist. This mirrors a real AD design
  consideration (computer-targeted policy needs linking at the Computers OU too) rather
  than a bug, but is worth deliberately fixing in a later pass if GPO-driven computer
  settings become more central.

## 12. Printer Management

- ✅ 20 `Printer` rows seeded with model, IP, location, driver, share path, spooler
  state, queue depth, consumables status.
- ✅ **Printer Management console** (`PrinterManagementApp.tsx`): queue depth and
  status visible per printer, with real actions — Clear Queue, Restart Spooler
  (clears stuck jobs and Error status), Bring Online/Take Offline, Reinstall Driver —
  all backed by `src/server/services/printerService.ts` and audit-logged.
- ✅ **Both seeded broken-printer scenarios are closeable end-to-end**: the stuck-queue
  printer (`Error` status, 14 jobs, dead spooler) via Restart Spooler, and the fully
  offline printer via Bring Online — both verified live, watching the
  `printer_online:<printerId>` ticket resolution check flip from fail to pass, and both
  covered by automated tests.
- ✅ The terminal's `Get-Printer`/`Get-PrintJob` commands read this same live data.

## 13. IT Knowledge Base and Documentation

- ✅ 54 articles seeded (spec required 50+), each with title, article ID (`KB0001`...),
  category, symptoms, procedure, and — for all but a handful where it genuinely
  doesn't apply — prerequisites, commands, expected results, alternatives, and
  escalation criteria. All articles are hand-written at this same depth now; the
  previous lighter "padding" template (which cycled a 20-topic list via modulo to
  fill 22 slots and silently duplicated 2 article titles as a result) was replaced
  entirely. Verified: 0 duplicate titles across all 54 articles.
- ✅ Articles are genuinely tied to this simulator's own tools/commands/consoles (e.g.
  "Unlocking an AD account" references `Unlock-ADAccount` and the exact resolution flow
  this app implements), not generic internet advice
- ✅ **Knowledge Base browser/search UI** (`KnowledgeBaseApp.tsx`): search, category
  filter, "bookmarked only" filter, detail view rendering every field.
- ✅ **Create/edit/delete/bookmark** — all real, in `knowledgeService.ts`. Create/edit/
  delete are admin-gated (a technician sees no "New Article"/"Edit"/"Delete" controls —
  verified the API itself also enforces this, not just the UI hiding buttons);
  bookmarking is per-operator and available to anyone, backed by the `ArticleBookmark`
  table.
- ✅ **Ticket ↔ KB article linking UI** — a `TicketKnowledgeLink`-backed "Link article"
  picker and a removable chip list live directly in the Service Desk's ticket detail
  view (`ArticlePicker.tsx` + the Knowledge Base section of `TicketDetail.tsx`).
- ✅ **"Convert a resolved ticket into a draft KB article"** — a real button on any
  Resolved/Closed ticket (`convertTicketToDraftArticle()`), pre-fills a new draft
  article from the ticket's description, resolution notes, and full activity log, and
  auto-links it back to the source ticket. Verified live and covered by an automated
  test (including the guard that blocks conversion of a still-open ticket).

- ✅ **Maintained KB (session 25)** — `src/server/knowledge/kbCatalog.ts` +
  `knowledgeSyncService.ensureKnowledgeBase()` (runs at startup and in the seed). One
  article per ticket scenario, generated from the scenario's own diagnosis/fix/verify
  text, plus 20 seed articles rewritten to match the simulator and new articles for
  major incidents, the outage runbook, Device Manager codes, hardware repair, System
  Tools, passwords, Remote Desktop and the desktop. Every ticket's level-3 hint links
  its article (no broken links; the missing "Windows Update error 0x80070422" article
  now exists). Additive and idempotent: KB numbers never change, nothing is deleted,
  and an article edited in the app is never overwritten. `tests/knowledge-base.test.ts`.

## 14. Interactive Training and Scenarios

- ✅ **A real training gameplay loop now exists** (`TrainingApp.tsx` +
  `trainingService.ts` + a new `TrainingAttempt` model persisting every attempt across
  refreshes). All three original seeded scenarios (Guided/Independent/Challenge) are
  linked to **real seeded tickets** (found by resolution-check type at seed time, not
  hardcoded IDs), so a training run has a genuine broken system to diagnose, not a
  placeholder.
- ✅ **Scoring reuses the exact same `validateResolution()` the Service Desk itself
  enforces** — there is no separate, softer "training mode" judgment of whether the fix
  was real. The rubric (deliberately simple and checklist-based per the project's own
  guidance, not a heuristic/ML system): resolved the real root cause (50 pts),
  documented work notes (30 pts), didn't leave the ticket reopened (20 pts); 70+ passes.
  **No artificial restriction on *how* the technician gets there** — any legitimate fix
  that satisfies the ticket's real resolution check counts, exactly as the spec asks.
- ✅ Attempts persist (`TrainingAttempt`, survives refresh/restart) with score/pass-fail
  history shown per scenario — basic progress tracking.
- ✅ Verified live end-to-end: scored a fresh attempt at 20/100 (failing) before touching
  anything, then unlocked the real account, added a work note, resolved the ticket, and
  a new attempt scored 100/100 (passing) — and covered by an automated test asserting
  the exact same before/after transition.
- 🟡 Honest limitations: difficulty scaling is a static int field (not adaptively
  generated faults), "Independent" vs "Guided" mode differ only in whether a hint line
  is shown (no deeper branching), and there's no fault-injection-on-demand for
  Challenge-mode scenarios beyond the one real ticket each is linked to — these are
  reasonable minimum-viable choices per the original plan's own guidance, not
  oversights, but worth revisiting if training depth becomes a priority.

## 15. Realistic Enterprise Behavior (interconnected scenarios A–E)

- ✅ **Scenario A (Account Lockout)** — fully implemented and tested end-to-end: find
  employee → inspect status → unlock → ticket resolution check passes → resolve
- ✅ **Scenario B (Laptop Replacement)** — fully implemented and tested end-to-end:
  locate the employee → find the `IN_REPAIR` failed asset → find an `IN_STORAGE` spare
  via Asset Management → check it out to the employee (real `assignedEmployeeId`/
  `status` mutation + `AssetMaintenanceEvent`) → ticket's `asset_assigned:` resolution
  check passes → resolve. Verified live via curl and covered by an automated test.
- ✅ **Scenario C (Printer Failure / spooler)** — fault, `service_running:<deviceId>:Spooler`
  check, and three interactive fixes: Remote Desktop > Services, `Restart-Service Spooler`,
  and Printer Management (covered by "[12.1] every scenario…")
- ✅ **Scenario D (Network/DNS Failure)** — fault, `dns_correct:<deviceId>` check, fixed in
  Remote Desktop > Network Connections or Settings > Network & internet
- ✅ **Scenario E (Employee Onboarding)** — generated `new_hire_onboarding` request tickets
  (check `onboarded:<first>:<last>:<dept>:<license>:<since>`). Employee Directory >
  **Onboard new hire** is the guided flow: AD account in the department OU → department
  group → license (seat-checked) → In Storage laptop check-out → Intune enrollment +
  domain join, each through the existing service, with per-step results; it stops at the
  first failure and leaves earlier steps done. Technicians can't do the enrollment step
  (same rule as Admin Control Panel). The steps can also be done by hand in each console;
  the check reads the end state either way (`onboardingService.ts`; unit test + 7
  browser checks)

## 16. Administrator Permissions and Security

- ✅ Real authorization layer: `requireOperator(role?)` in `src/lib/auth.ts`, enforced
  server-side on every mutating route, not just hidden in the UI
- ✅ Two roles seeded and behaviorally distinct: ADMIN (full access) vs. TECHNICIAN
  (blocked from employee deletion, device deletion, operator management, and
  organization reset — verified live and by automated test: 403 + audit log entry)
- ✅ **Administrator Control Panel now exists** (`AdminControlPanelApp.tsx`, admin-only —
  a technician opening it sees an explicit "Administrator access required" message, not
  a broken or empty screen): **Operator Accounts** (create new login accounts with a
  role, promote/demote, delete — with guards against an admin demoting or deleting
  their own currently-signed-in account), **Enroll Device** (creates a real,
  domain-joined, Intune-enrolled computer with the standard service set — appears
  immediately in ADUC/Intune/Remote Desktop), **Reset Organization** (see below).
  Creating employees/tickets already live in their respective apps (Employee Directory,
  Service Desk) rather than being duplicated here; simulating outages/injecting faults
  at runtime already live in Network Administration and Printer Management (built in
  Phase 5) — the control panel's "Reset Organization" tab explicitly points there
  instead of re-implementing them.
- ✅ **"Reset the entire fictional organization"** — a real, verified-live action
  (`POST /api/admin/reset-organization`) that shells out to the exact same, already-
  tested `prisma/seed.ts` (not a second, divergent reset code path), confirmed to wipe
  and deterministically reseed in ~2 seconds. Because this also wipes the Operator/
  Session tables, it correctly logs out every signed-in operator (including whoever
  triggered it) — verified live: the triggering admin's session was immediately
  rejected afterward, a freshly-created test operator account was gone, and the
  original seeded administrator credentials worked again against the fresh data.
- ✅ **Primary administrator** (legacy backend): a generic, fictional identity by default, `admin` /
  "IT Administrator" (the same administrator the Spring baseline has), configurable with `MRTA_ADMIN_USERNAME`,
  `MRTA_ADMIN_FIRST_NAME` and `MRTA_ADMIN_LAST_NAME`. Password comes from `MRTA_ADMIN_PASSWORD` in the gitignored
  `.env` (never in source/docs/API responses), bcrypt-hashed. Startup never creates a second administrator, renames
  an account or rewrites history: a database whose administrator has another username keeps it (and says so) until
  `.env` names it. `npm run db:migrate-admin` is the explicit path: with another username configured it renames a
  legacy `admin` row in place (same id: tickets, audit history, bookmarks preserved; old sessions signed out).
  Matching Employee record in IT/Domain Admins. (Before publication the default was the creator's own name; see
  CHANGELOG.)
- ✅ Ticket API responses no longer include the assigned technician's `passwordHash`
  (`GET /api/tickets/[id]` and assign responses previously returned the full Operator row)
- ✅ Audit log inspection — real, working, shows both successful actions and denied
  permission attempts (`AuditLogApp`)
- ✅ Limited "employee" persona — `EMPLOYEE` operator role linked 1:1 to an `Employee`
  (`portalService.ts`, `src/lib/portalAuth.ts`, `/portal`). Employees sign in on the same
  login page and land in the self-service portal: their own tickets (public comments
  only — internal notes, checks and scenario data never leave the server), new requests
  (optionally about one of their own devices), replies (a reply to a Pending User ticket
  hands it back to IT), their devices, account status, and password change. Sign-in and
  every request follow the employee's real AD/Entra state: disabled, locked out (bad
  portal passwords count toward the 5-attempt lockout), expired, Conditional Access
  blocked, or sessions revoked by IT all end access. `requireOperator()` denies EMPLOYEE
  on every staff route (audited `PERMISSION_DENIED`); a test asserts every staff route
  calls it and every portal route calls `requireEmployee()`. Admins create, reset (temporary
  password, must change at first sign-in) and delete portal accounts in Admin Control Panel
  > Portal Accounts. Technicians can reply to the requester from Service Desk. No
  plaintext password in source: an optional demo login is seeded only from
  `MRTA_DEMO_EMPLOYEE_PASSWORD` in `.env`. Verified by 8 tests, 16 curl checks and a
  browser run (12/12)

## 17. UI and Design Requirements

- ✅ Windows-11-inspired visual design, consistent Lucide iconography, Tailwind-based
  professional styling, responsive window layout within the desktop
- ✅ Searchable/sortable tables (Employee Directory, Service Desk, Audit Log)
- ✅ Context menus (right-click) — a reusable `ContextMenu` component
  (`src/components/shared/ContextMenu.tsx`, dismisses on outside click or Escape),
  wired into the two rows the spec names as examples: right-click a Service Desk
  ticket for "Assign to me"/"Resolve" (same `PATCH /api/tickets/[id]` calls as
  `TicketDetail.tsx`'s buttons, correctly disabled when already assigned/already
  resolved), and right-click an Intune device for "Sync"/"Restart" (same
  `POST /api/devices/[id]/actions` calls as `DeviceDetail.tsx`'s buttons, including
  Sync's simulated latency/failure). No new endpoints or logic — every item calls
  the exact same service path as its existing toolbar-button equivalent.
- ✅ Modal dialogs (New Employee, New Ticket, New Group, New GPO, New Policy, New
  Article, New Operator, and more)
- ✅ Toast notifications (success/error/info, auto-dismiss, dismissible)
- ✅ Loading states (spinners on detail panels, disabled buttons mid-action)
- ✅ Error messages (inline form errors, toast errors, resolution-check rejection reasons)
- ✅ Keyboard shortcuts — Escape closes the Start Menu, or the focused window if the
  Start Menu is already closed and focus isn't inside a form field; Ctrl+Alt+Arrow
  snaps (Left/Right/Up) or minimizes (Down) the focused window; Ctrl+Alt+Space toggles
  the Start Menu. Deliberately avoids hijacking browser-reserved combinations like
  Ctrl/Cmd+W or Alt+Tab, which a page's JavaScript can't reliably intercept anyway.
- ✅ Window snapping — dragging a window's title bar to the left/right/top screen edge
  shows a live blue preview rectangle and snaps it to half/half/full on release
  (`windowStore.ts`'s `snapZoneForPointer`/`rectForSnapZone`/`snapWindow`); restoring
  uses the same `prevBounds` mechanism un-maximizing already used.
- ✅ Desktop shortcuts present for every implemented app (Employee Directory, Service
  Desk, Asset Management, Active Directory, Entra ID, Intune, Remote Desktop, Network
  Administration, Printer Management, Knowledge Base, Training, Audit Log, Admin
  Control Panel) and honest placeholders for the rest (Settings)

## 18. Data Persistence and Integration

- ✅ One consistent Prisma schema covering every entity the spec lists (Users,
  Departments, OUs, Security Groups, Devices, Assets, Tickets, Ticket Comments, Audit
  Events, Knowledge Articles, Configuration Policies, Network Resources, Licenses,
  Software Installations, Training Scenarios) — modeled up front in Phase 1 specifically
  so later phases are additive, not schema-churning
- ✅ Referential integrity — enforced by Prisma/SQLite foreign keys, **and the
  highest-risk multi-record operations are now wrapped in real `prisma.$transaction`
  calls**: employee creation + its initial Entra sync, AD enable/disable + its Entra
  mirror, and every asset lifecycle action (check-out/check-in/transfer/retire/repair)
  + its maintenance-log entry — all atomic, so a crash mid-sequence can no longer leave
  a half-provisioned employee or a state/log mismatch. Audit-log writes remain outside
  the transaction boundary deliberately (a common real-world pattern: the audit trail
  is best-effort telemetry, not part of the core domain-state ACID boundary — losing an
  audit entry to a crash is acceptable; losing data consistency is not). Not every
  service function needed this treatment — only ones with more than one write to the
  core domain model; single-write actions were already atomic by construction.
- ✅ Shared event system — not a formal pub/sub bus, but implemented in practice as
  synchronous service-layer calls that cascade correctly (disable AD account →
  synchronously updates Entra fields in the same function) and are covered by tests
- 🟡 Configurable asynchronous jobs — manual Entra sync and Intune device sync now
  simulate realistic latency (0.5-1.6s) and an ~8% transient-failure rate
  (`src/lib/simulatedLatency.ts`, applied at the API route boundary so a failure never
  partially mutates state and is logged to the audit trail with `success: false`) —
  this satisfies the spec's "synchronization delays, failures" language. What's still
  not implemented: these remain request/response-synchronous (the HTTP call itself
  waits out the delay) rather than true fire-and-forget background jobs backed by a
  job queue/table polled independently of any request — device check-ins (the
  passive `lastCheckIn` bump, distinct from the manual "Sync" action above) still
  complete instantly. A real job queue is a bigger
  architectural change; it was a "genuinely optional" item in the development backlog (not published).
- ✅ Persists across browser refresh and server restart — **verified live this session**
  (killed and restarted the production server mid-session; all mutations survived)

## 19. Initial Seed Data

| Requirement | Required | Actual | Status |
|---|---|---|---|
| Fictional employees | 150+ | **156** | ✅ |
| Hardware assets | 200+ | **249** | ✅ |
| Managed computers | 100+ | **144** | ✅ |
| Printers | 20+ | **20** | ✅ |
| Servers | 10+ | 10 servers within 20 total `NetworkResource` rows (2 DC + 2 DNS + 1 DHCP + 2 file + 1 print + 2 app) | ✅ |
| Security groups | 20+ | **25** | ✅ |
| Organizational units | 15+ | **17** | ✅ |
| Historical tickets | 30+ | **32** closed/resolved | ✅ |
| Active tickets | 15+ | **16** | ✅ |
| Knowledge base articles | 50+ | **55** | ✅ |
| Intune configuration policies | multiple | **7** | ✅ |
| Group Policy Objects | multiple | **5** | ✅ |
| Preconfigured troubleshooting scenarios | several | **3** `TrainingScenario` rows, each linked to a real ticket, with a working scoring loop | ✅ |
| Coherent org (depts, managers, realistic access) | — | 11 departments, manager hierarchy with directors/leads, department-appropriate security groups, M365 licenses tiered by role (E3/E5/F3) | ✅ |

Seeding is deterministic (`faker.seed(4200)` + a seeded-RNG `pick()` helper, fixed this
session after discovering the original helper used `Math.random()` and was *not*
actually reproducible despite claiming to be — reseeding now always produces identical
employee/asset/device counts, verified by running `npm run db:seed` twice and diffing
output).

## 20. Implementation Requirements (process rules)

- ✅ Rule 1–3 (architecture/schema/modules defined before UI, foundation before advanced
  features, shared backend before decorative UI) — followed: full schema written in
  Phase 1 before any app-specific UI
- ✅ Rule 4 (every button real or clearly labeled unavailable) — upheld, see section 1
- ✅ Rule 5 (no placeholder screens / fake success / disconnected forms) — upheld
- ✅ Rule 6 (persistent CRUD) — Employee + Ticket CRUD both fully persistent
- ✅ Rule 7 (validate inputs, enforce permissions) — server-side validation on required
  fields, role enforcement on all mutating routes
- ✅ Rule 8 (error handling + audit logging) — `withApiErrors` wrapper + `AuditEvent` on
  every mutation and every denial
- ✅ Rule 9 (automated tests for critical workflows) — `tests/admin-workflows.test.ts`,
  5/5 passing, exercises real service functions against the real DB, not mocks
- ✅ Rule 10 (launchable locally with clear setup) — `README.md` has exact commands
- ✅ Rule 11 (all source/config provided) — yes, full source in this repository
- ✅ Rule 12 (track incomplete features explicitly) — this document
- ✅ Rule 13 (don't claim done until tested) — every ✅ above was verified this session,
  either by automated test or live curl walkthrough recorded in the transcript
- ✅ Rule 14 (maintain implemented/partial/pending checklist) — this document
- ✅ Rule 15 (prefer fewer working features over many fake ones) — followed throughout

**Phase status:** Phase 1 ✅ complete. Phase 2 ✅ complete. Phase 3 ✅ complete. Phase 4
✅ complete. Phase 5 ✅ complete (a real xterm.js-backed PowerShell/CMD terminal with
every spec-listed command implemented against the same service layer the GUI consoles
use; a Network Administration console with real outage simulation that `ping`/
`nslookup`/`Test-NetConnection` genuinely consult; a Printer Management console closing
both seeded printer fault scenarios). Phase 6 ✅ complete (a real Knowledge Base
browser with create/edit/delete/bookmark and ticket linking, plus a working Training
mode whose scoring reuses the Service Desk's own resolution-validation engine — no
separate, softer judgment). **Phase 7 🟡 — not complete.** Done: Administrator Control
Panel, transactions, window snapping, context menus, simulated sync latency, Settings app,
Windows Update, tray flyouts, AD account/password expiration, Entra roles / enterprise
apps / revoke sessions / device objects / What If, Task Manager, Disk Management, File
Explorer, real `netstat`/`net use`/`taskkill`, Intune baseline/app policies evaluated,
guided onboarding (Scenario E), detailed session results and history, ticket attachments,
Device Manager drivers, Registry Editor, `sfc`/`DISM`, service startup types, and the
limited employee persona (self-service portal). **Phase 7 ✅** — every item tracked for it
in this checklist is implemented and verified. Remaining 🟡 entries elsewhere are
documented simplifications (e.g. synchronous simulated latency instead of a job queue,
SQLite instead of Postgres, since resolved: the default backend has used PostgreSQL since
the 2026-12-02 Spring Boot migration), not missing features.

## 21. Acceptance Tests

| # | Test | Status | Evidence |
|---|------|--------|----------|
| 1 | Create employee in AD → sync to Entra → find in directory | ✅ Pass | Automated test + live curl this session |
| 2 | Lock account → ticket → unlock → login works → resolve | ✅ Pass | Automated test + full live curl walkthrough |
| 3 | Assign laptop → asset management reflects it | ✅ Pass | Automated test + live curl walkthrough (Asset Management app) |
| 4 | Disable adapter → connectivity fails → re-enable → restored | ✅ Pass | Automated test + live curl walkthrough (Remote Desktop Network/Device Manager tabs) |
| 5 | Stop spooler → print fails → restart → test page prints | ✅ Pass | Automated test + live curl walkthrough (Remote Desktop Services tab) |
| 6 | PowerShell command modifies AD account, visible in ADUC | ✅ Pass | Automated test using the spec's exact example (`Get-ADUser -Properties LockedOut` → `Unlock-ADAccount` → re-run shows updated state) + live curl walkthrough |
| 7 | Change Intune policy → device check-in → compliance updates | ✅ Pass | Automated test + live curl walkthrough (edited BitLocker policy, re-synced, watched compliance flip both directions) |
| 8 | Create → assign → work notes → resolve real issue → close → history preserved | ✅ Pass | Service Desk app, full flow exercised live |
| 9 | Restart app → data persists | ✅ Pass | Verified live: killed + restarted server, all mutations intact |
| 10 | Technician attempts admin-only op → denied + logged | ✅ Pass | Automated test + live curl: 403 + audit entry |

**All 10 of 10 acceptance tests now pass.** Every one verified both by an automated
test (`tests/admin-workflows.test.ts`, `tests/simulator-improvements.test.ts`, `tests/tickets-and-sessions.test.ts` — 71/71 passing) and a live curl walkthrough
against the running application this session.

## 22. Final Expectations

Not independently checklist-able — this section is the overall bar, and progress toward
it is exactly what sections 1–21 above measure. Current honest assessment, updated
after Phases 2–7: **every one of the spec's named consoles and workflows now exists and
is genuinely functional** — ADUC console, Entra Admin Center, Intune Admin Center with a
real policy-evaluation engine, Asset Management, a real PowerShell/CMD terminal
implementing every listed command, Remote Desktop, Network Administration, Printer
Management, a Knowledge Base browser with ticket integration, a working Training mode,
and an Administrator Control Panel — plus, beyond the original scope, a background
ticket generator that makes realistic situational tickets arrive on their own against
real applied faults. All 10 of the spec's own acceptance tests pass, both by automated
test and live verification against the running app. Since the original 7 phases
completed, window snapping, several more keyboard shortcuts, simulated sync
delays/failures, software install/uninstall as a real interactive action, and the
GPO-to-Computers-OU linking gap have all also been closed. What remains (tracked
honestly, not hidden) is narrower still: some deeper modeling gaps noted inline throughout this
document (local users/groups, individual firewall rules, domain join/removal as an
interactive action, a real background job queue rather than request/response-
synchronous simulated latency). The prioritized remainder was kept in a development backlog that is not published.

## 23. Advanced Enterprise Troubleshooting Expansion (session 24)

Verified by `tests/zz-operations.test.ts` and a browser run on a database copy unless noted.

- [x] Major incidents: dashboard, statuses, correlation, communications, two-way links,
      revalidation, independent faults, difficulty budget (16 templates).
- [x] Device Manager: per-model tree, Properties, driver store, Codes 10/22/28/31/43,
      enable, disable, update, rollback, uninstall, scan, restart, recovery from offline.
- [x] Technician mistakes: state-based rules, secondary tickets, risk levels and
      confirmations, audit-based recovery, session statistics. Not modeled: wrong file
      (the simulator has no file deletion). A wrong close is refused by the validator, so
      it can't happen; a needless vendor escalation is recorded.
- [x] Hardware: diagnostics, work orders, parts, compatibility, Awaiting Parts, on-site
      repairs, verification, lifecycle, retirement recommendation.
- [x] Unified scenario definition with transactional generation.
- [x] Cross-app integration: Service Desk, Remote Desktop, Intune, AD/Entra, Assets,
      Printers, Network Administration, portal, Session Results.
- [x] 120 random-arrival scenarios, 16 incident templates, 1 secondary scenario family.
      All 120 are generated and solved through services in `[12.1]`. Only the five
      acceptance flows ran in a browser.
- [x] Technician exclusion, including all 11 listed test cases.
- [ ] Not play-tested over long sessions: incident frequency and part stock may need tuning.


## 24. Taskbar, incident workflow, icons, remote shortcuts, password policy (session 25)

Verified by `tests/desktop-shell-and-passwords.test.ts`, the two new incident tests in
`tests/zz-operations.test.ts`, and a scripted Chrome run (41 checks) against a production
build: taskbar and incident checks on a **copy** of `prisma/dev.db`, Remote Desktop and
password checks on a freshly seeded throwaway database.

- [x] Major incident root-cause deadlock fixed. The root cause can be recorded or edited at
      every stage (Investigating moves to Identified; later stages are kept). Explicit
      transition table (`INCIDENT_TRANSITIONS`), specific refusals, conditional updates,
      closure requirements shown separately from related tickets. Root-cause changes are
      audited (`MAJOR_INCIDENT_ROOT_CAUSE` / `_EDIT`, previous value kept in the timeline).
      Resolved/closed records with no root cause can be completed without changing status
      or timestamps. The stuck `MI0001003` was recovered on a database copy; the real one
      is left for you to complete.
- [x] Taskbar: icon-only, pinned + running apps, drag to reorder (pointer events + FLIP-
      style transforms, no new dependency), drop indicator, click vs drag separated, Escape
      cancels, Alt+Shift+Arrow reorders from the keyboard, right-click pin/unpin/close,
      order and pins saved per operator in this browser's localStorage.
- [x] Taskbar overflow: horizontal scroll (trackpad, mouse wheel), left/right arrows, the
      active app scrolled into view, edge auto-scroll while dragging, never under the tray.
- [x] Icon registry `src/components/icons/appIcons.tsx`: inline SVG, colourful, used by the
      desktop, taskbar, Start menu and search, window title bars, and every remote surface.
      Not vendor artwork: generic symbols for what each tool does (the vendor-style icons
      and the Windows logo on the Start buttons were replaced for v1.0.0).
- [x] Remote desktop shortcuts: every built-in Windows tool plus the shortcuts of the
      computer's own SUCCEEDED `SoftwareInstallation` rows (`src/lib/remoteApps.ts`).
      Installed apps open a window whose state comes from live device data
      (`remoteAppService.launchRemoteApp`: install, active `DeviceIssue`s, connectivity,
      Exchange/DNS outages). Column-major grid, no overlap, never under the taskbar,
      sideways scroll when needed, drag to rearrange (saved per computer in localStorage).
- [x] Password policy: 8+ characters with upper, lower, number and special character
      (`src/lib/passwordPolicy.ts`), enforced on operator create/change, portal
      create/reset/change (incl. first sign-in), and AD/Entra resets; live checklist in
      every form. The domain password GPO is reconciled to 8 on server start. Existing
      credentials are never re-validated.
- [ ] Not modeled: separate Outlook/M365/Windows Security admin apps on the main desktop
      (they don't exist as simulator apps), multiple windows per app (apps are
      single-instance), server-side storage of taskbar/desktop layout (browser-local).
- [x] Network outage diagnosed (session 25, follow-up): all 20 resources Offline in
      `dev.db` were 20 "Simulate outage" clicks on 2026-11-04 16:27:45–16:28:00, not a
      bug. "Simulate outage" now asks for the high-risk confirmation, and Network
      Administration shows a banner with **Restore all** (`restoreAllNetworkResources`,
      audited; a resource whose own service is stopped stays down).
- [x] Knowledge Base brought up to date: 159 articles on a copy of dev.db (105 added, 20
      rewritten), every scenario linked from its hints. See section 13.

## 25. Staff accounts, ticket reassignment, sign-in page, license inventory (session 26)

Verified by `tests/zy-staff-accounts.test.ts` (13 tests), the reworked requester tests in
`tests/zz-operations.test.ts`, and a scripted Chrome run (31 checks, scenarios A–E) against
a production build on a **copy** of `prisma/dev.db`. Schema change: one additive
migration (`20261110064556_staff_accounts_linked_to_employees`: `Operator.staffEmployeeId`,
`deletedAt`, `deletedUsername`), proven row-for-row identical on a copy before applying.

- [x] Deleting a staff login archives it (`operatorService.deleteOperator`), in one
      transaction: active tickets lose the assignee and show in Unassigned (Assigned / In
      Progress → New; New, Reopened and Pending keep their status); Resolved/Closed keep
      their technician; open major incidents lose their owner (timeline note); sessions
      end; username freed (`deletedUsername` keeps the original). One `TICKET_AUTO_UNASSIGNED`
      audit entry + ticket activity per ticket. Nothing else is deleted. Confirmation dialog
      shows the real counts (`GET /api/operators/[id]/impact`); Service Desk refreshes via
      `mrta:tickets-changed`. Self-delete and last-admin delete/demote are refused.
- [x] Sign-in page "Available Accounts": active ADMIN/TECHNICIAN logins from the database
      (name, username, role), click fills the username only, no secrets; deleted and
      offboarded accounts disappear. `MRTA_SHOW_ACCOUNT_LIST=false` hides it.
- [x] Staff logins are real employees (`staffProvisioningService.ts`): new or linked
      Employee (stable id), AD account in the IT OU with UPN/email/job title, role groups
      (Help Desk L1/L2; IT-SystemAdmins + Domain Admins for admins), Entra sync, Microsoft
      365 E3, and a laptop (spare from storage, else a newly provisioned asset) as the next
      `NST-LT####`, Intune-enrolled, domain-joined, compliance evaluated. All in the same
      transaction as the login. Existing logins are backfilled at startup (idempotent);
      role changes update admin groups. The directory refuses to delete an employee
      behind an active staff login.
- [x] Requesters: every active employee can raise a ticket, IT staff included, except the
      technician working the session and anyone signed in to the staff console. The old
      "exclude all staff" setting and the IT-department filters in the scenario pickers
      are gone; Admin Control Panel > Incoming Tickets explains the rule.
- [x] Admin password reset for other staff (`resetOperatorPassword`, `POST
      /api/operators/[id]/password`): admin-only (route + service), password policy, all of
      the target's sessions end, AD password-last-set and Entra sync updated,
      `OPERATOR_PASSWORD_RESET` audit without password or hash. Own password stays under
      Start > Password.
- [x] License inventory (`licenseInventory.ts`): assigned = assignment rows; every SKU's
      total >= max(non-terminated employees, assigned); grows automatically, never
      shrinks; `ensureLicenseCapacity` runs at startup, in the seed, and inside every
      assignment/provisioning transaction (`LICENSE_CAPACITY_ADJUST` audit). E5's −20
      availability is repaired without removing assignments. Employee Directory,
      onboarding, scenarios and provisioning all read the same counts.
- [x] Asset Management search also matches computer name and assigned person.
- [ ] Not changed on purpose: an ADUC/Entra password reset of a staff member's employee
      doesn't change their simulator login, and disabling their AD account in ADUC doesn't
      block the login (only offboarding does — and, since session 27, the Admin Control
      Panel's Disable Account, which blocks both). Generated tickets can now target IT staff, and
      a scenario fault on another technician's account must never lock a real login out.

## 26. Onboarding computers, React errors, account lifecycle, portal tickets (session 27)

Verified by `tests/session-timeline.test.ts` (4), `tests/onboarding-computers.test.ts` (12),
`tests/zx-account-lifecycle.test.ts` (8), `tests/workplace-portal-tickets.test.ts` (8), the
full suite (249), and `npm run test:browser` on a copy of `prisma/dev.db`. Schema: one
additive migration `20261111170000_onboarding_reservations_account_deletion_portal_intake`
(ADD COLUMN only, rehearsed on a copy).

- [x] Duplicate React key `'0m'` on the session results page: root cause (rounded-minute
      bucket labels used as keys; repeated axis ticks) fixed in
      `src/lib/sessionTimeline.ts`, `sessionStatsService`, `SessionSummary`. Frozen
      summaries re-labelled on read. Browser run: 0 duplicate-key warnings.
- [ ] The "eight session errors" can't be itemised: the app never stored client-side
      errors, and the dev log only contains the 96 duplicate-key messages above. No
      error-tracking model was added.
- [x] Onboarding: Auto-Assign Laptop / Desktop, choose a specific spare, Autofill Next
      Available Name (`computerAssignmentService.ts`); reservation claims with expiry and
      release on cancel/close/unload/failure; concurrency-safe; checkout updates Asset,
      Device (AD/Intune), assignment, audit and Remote Desktop in one transaction; clear
      message when nothing is eligible.
- [x] Account lifecycle (`accountLifecycleService.ts`): Disable / Reactivate, Remove
      login, Permanently delete with impact summary and typed confirmation; tickets back
      to Unassigned; licenses and devices released; history kept (employee tombstone with
      `deletedAt`); `PRAGMA foreign_key_check` clean; self and last usable admin protected;
      disabled/deleted logins refused at sign-in and on existing sessions.
- [x] Portal tickets (`portalTicketService.ts`): EXISTING_FAULT / SIMULATED_FAULT /
      MANUAL_TRIAGE intake into the one Ticket table and the Unassigned queue; topic
      preview with "this describes my problem" confirmation; scenarios restricted to the
      reporter's own resources and verified before commit.
- [x] Resolution notes and attribution (`ticketResolutionService.ts`): automatic notes
      from scenario cause, audited actions and validator result (says so when no action
      was recorded); `resolvedBy*` (SYSTEM or technician), `correctiveAction*` (who
      really fixed it), `resolutionNotesBy`, assignee all separate; manual resolve/close
      without a validator requires cause-or-unknown, action and verification.
- [x] Portal: own tickets with status, notes, who resolved/fixed, auto-close time, live
      refresh, comments; reopen while Resolved (pauses automatic resolution if the check
      still passes); ownership enforced in the service; Closed → new request.
- [ ] Classification is keyword rules over the scenario symptom families, not language
      understanding; anything it misses goes to manual triage (never auto-resolved).

## 27. Live Technician Activity and Automated Support (session 28)

Verified by `tests/workplace-technician-automation.test.ts` (13), the full suite (263) and
`npm run test:browser` (20 steps) against a production build on a copy of `prisma/dev.db`.
Schema: `20261111200000_ticket_events_and_automation_runs` (two CREATE TABLEs).

- [x] Persistent timeline (`TicketEvent`): id, ticket, time, category, employee-facing
      description, actor + actor type (TECHNICIAN / AUTOMATION / SYSTEM / EMPLOYEE),
      on-behalf-of, resource, outcome, diagnostic, visibility, technician detail.
- [x] Projection from TicketActivity, customer comments and AuditEvent rows on the
      ticket's own resources (`ticketEventService.projectTicketEvents`): after every
      mutating request and every second; idempotent by dedupe key.
- [x] Employee wording for audited actions (services, adapters, DNS/IP, accounts,
      printers, drivers, updates, repairs…); no secrets or raw audit details.
- [x] Real-time delivery: SSE (`/api/portal/tickets/[id]/stream`, staff
      `/api/tickets/[id]/stream`), Last-Event-ID resume, tabs in sync, history on refresh;
      ownership enforced on every poll; stream ends when the session does.
- [x] Stage tracker (Waiting → Investigating → Diagnosing → Applying Fix → Verifying →
      Resolved → Closed) derived from events and status.
- [x] Automated Support executor (`automationService.ts`): persisted plan, one step per
      tick, conditional claim + lock expiry, bounded retries, ownership re-check before
      every change, out-of-band connection for offline devices, failure hand-off note,
      manual takeover (button and on reassignment), cancellation when someone fixes it first.
- [x] Playbooks (`src/server/automation/playbooks.ts`) for 24 check kinds; 60 of 120
      scenarios automated and verified by the coverage test.
- [x] Notes: Investigated / Found / Action taken (with times; other people's audited
      actions listed separately) / Verification / Resolved by Automated Support.
- [x] Attribution: `resolvedByType = AUTOMATION`, fixer = Automated Support (from the audit
      log), the assignee is the automation identity, never a named person.
- [ ] Only audited actions appear: read-only lookups that aren't audited (e.g.
      `Get-Service`, opening a console) don't show as diagnostics for human technicians.
- [ ] Automation runs only while the server runs (the 1-second timer); runs resume
      where they stopped after a restart. A takeover during a step that is already
      inside a service call lets that one call finish.
- [ ] Only SIMULATED_FAULT portal tickets are automated. Linked (EXISTING_FAULT) tickets
      resolve with the original ticket, but they don't mirror its automation timeline.
      A reopened ticket goes to a technician (one run per ticket).
- [ ] Settings are environment variables (`MRTA_AUTOMATION_ENABLED`,
      `MRTA_AUTOMATION_STEP_MS`, default 2500); there is no Admin Control Panel toggle yet.


## 28. Organization migration utility (session 29)

Full procedure: `ORG-MIGRATION.md`. A newly seeded `prisma/dev.db` is Northstar; databases created before the
rebrand keep their earlier identity until migrated.

- [x] Central organization settings (`OrganizationSettings` row, additive migration
      `20261111210000_organization_settings`): name, short name, email domain, AD domain,
      hostname prefix, Service Desk name, portal name, earlier identities, revision.
- [x] Every place that named the organization reads it: sign-in page, app/portal titles, taskbar, Wi-Fi,
      terminal banner and prompt, ADUC/Entra/OU panels, onboarding, Remote Desktop, Settings,
      servers (`srv()`), DNS/FQDNs, certificates, registry, software catalog, enterprise apps,
      scenarios and incidents, hints, Knowledge Base, employee replies, seed.
- [x] New employees, computers (`<prefix>-LT/DT`, shared counter across prefixes), asset tags
      (one sequence across prefixes) and tickets use the current settings.
- [x] `npm run org:migrate` (interactive, defaults = current values, validation as you type)
      and `-- --dry-run` (read-only; proven byte-identical by a test).
- [x] Preview: current vs new, counts (identities, mail, UPNs, directory records, hostnames,
      servers, device references, …), conflicts, not-migrated items, history kept.
- [x] Conflict detection before any change (name/e-mail/OU collisions, 15-character limit,
      live reservations, invalid values).
- [x] Typed confirmation; refuses while the database is open elsewhere; verified backup
      (VACUUM INTO, integrity, counts, SHA-256, manifest); one transaction with the write
      lock held, plan re-validated, verification (fingerprints, history hashes, FK and
      integrity checks) before commit; rollback on any failure (tested).
- [x] Open tickets naming a renamed computer get an internal note; history is untouched and
      still linked by id.
- [x] `npm run org:restore`: verified backups only, shows what it overwrites, `RESTORE`
      confirmation, safety backup, atomic swap, verification.
- [x] Tests: `tests/zzz-org-migration.test.ts` (11 tests covering the 20 requested checks);
      browser smoke passes on a migrated copy (`SMOKE_SOURCE_DB`, `SMOKE_HOST_PREFIX`).
- [ ] Asset tags, Knowledge Base titles, edited KB articles, unprefixed hosts (e.g.
      `PRINTSRV01`) and external addresses are not renamed (reported in the preview).
- [ ] The simulator must be stopped to migrate or restore. The open-database check needs `lsof`
      (macOS/Linux) or Windows PowerShell 5.1 (Windows); without it both commands refuse.
- [ ] SQLite only. Internal environment variable names and cookie/storage keys are unchanged.

## 29. Network Monitoring and the file server as real infrastructure (session 30)

Backup before any change: `~/mrta-db-backups/dev-20261111-221812-before-monitoring-fileserver.db`
(verified). Additive migrations only: `20261112000000_network_monitoring_and_file_server`,
`20261112010000_monitoring_secondary_channel`. `prisma/dev.db` was never reseeded.

**Network Monitoring app** (`network-monitor`, `monitoringService.ts`)
- [x] Dashboard: health summary, Up / Down / Warning / Paused / Unknown counts, active and
      unacknowledged alarms, recent recoveries, availability over the retention window.
- [x] Hierarchy Organization > Site > group (Network Infrastructure, Servers, Printers,
      Workstations), built from records (`org()`, office locations); nothing hard-codes the organization.
- [x] Discovery from real records: every `NetworkResource`, `Printer` and Windows computer;
      idempotent; removed devices stay removed; "Add device" lists unmonitored targets.
- [x] Sensors read live state, never invented: Ping, CPU, Memory, Disk, NIC/interface, DNS,
      DHCP, Windows service, Printer (SNMP-style), SMB, Shares, DNS record. A host that
      doesn't answer has no latency value.
- [x] Sensor detail: thresholds (admin-editable, validated), graph, 6-hour sample history
      (pruned), events, related tickets and incidents.
- [x] Topology map: tidy tree from the real topology; a failed switch/uplink takes down only
      what is behind it (sensors and links).
- [x] Alerts: Warning/Critical, acknowledge with a note (audited) — acknowledging never
      changes the sensor or clears the alert; recovery is automatic when the state is fixed.
- [x] "Create ticket" from an alert (real check: the root cause, not the symptom); several
      reports behind one failed server are correlated into a major incident.
- [x] Admin-only configuration (discover, add/remove device or sensor, pause/resume,
      thresholds) behind `requireOperator("ADMIN")`; technicians can acknowledge and raise
      tickets. Removing monitoring never deletes the device.

**File server** (`fileServerService.ts`, `fileServerAdminService.ts`, `driveMapService.ts`)
- [x] Real persistent file system (`ShareItem`): folders, files, contents, sizes, quotas,
      volume capacity; access log (30 days).
- [x] Share permissions and NTFS permissions evaluated together (most restrictive wins),
      nested groups, deny entries, per-folder inheritance and explicit entries.
- [x] File Server Manager app: servers, services, DNS A record, volume (cleanup / extend),
      power on, shares (create, rename, describe, quota, enable/disable, owner), share and
      NTFS ACL editors, effective-access check, folders, connections, history.
- [x] File Explorer (Remote Desktop and the portal's My Files) runs as the signed-in user:
      This PC, drives, Network, browse, open/edit, new, rename, copy, cut/paste, delete,
      map/disconnect drive, gpupdate. Errors are real Windows errors (code shown to
      technicians only).
- [x] Mapped drives: per user, persistent or not (non-persistent ones vanish at sign-in),
      alternate credentials, Group Policy drive maps with group targeting (GPO editor in
      ADUC > Group Policy), applied at sign-in or `gpupdate`.
- [x] Commands: `net use` (list/map/delete/`/persistent`), `Get-SmbShare`,
      `Get-SmbShareAccess`, `Get-SmbMapping`, `New-SmbMapping`, `Remove-SmbMapping`,
      `Test-Path`, `Get-Acl`, `dir`/`Get-ChildItem`/`type` on UNC and drive paths, `gpupdate`,
      `gpresult`, `Get-/Add-/Set-DnsServerResourceRecordA`.
- [x] Breakable dependencies: server power, SMB (LanmanServer), DNS A record, switch path,
      client adapter, volume space, share enabled, share name.
- [x] Nested groups editable in ADUC (Groups > nested groups, risk-confirmed).

**Access requests** (`accessRequestService.ts`)
- [x] Portal form: share, Read or Modify (Full Control refused), justification, comments,
      temporary access (1–365 days). Creates a real REQ ticket in Pending Approval.
- [x] Approver = share owner; no owner → administrative review (never automatic); the
      requester can't approve their own request; a technician can't approve by changing
      the status (refused and audited); administrator override needs a reason and is
      recorded as an override.
- [x] Fulfilment is a separate step after approval: adds the approved group, then verifies
      effective access and that the share opens from the requester's computer; a failed
      verification keeps the ticket open.
- [x] Lifecycle resolves it with factual notes; the employee's copy omits the AD group and
      verification detail. Temporary access is removed when it expires (audited).
- [x] Approvals page in the portal for owners; Access Request panel in Service Desk.

**Scenarios, hints, KB, automation**
- [x] 19 shared-drive scenarios (`scenarios/shares.ts`): missing group, NTFS wrong, share
      permission wrong, drive not persistent, GPO targeting, server offline, SMB stopped,
      stale DNS record, adapter disconnected, share renamed, stale server path, storage
      full, read not modify, subfolder denied, nested group, temporary access expired,
      switch after outage, saved credentials, wrong drive letter. Each passes [12.1].
      Together with the portal access request that makes 20 workflows.
- [x] New check kinds: `share_reachable`, `share_writable`, `folder_access`, `drive_mapped`,
      `dns_record_correct`, `access_request_fulfilled` (the share scenarios also use the
      existing `network_resource_online`, `infra_service_running`, `share_access`); hints,
      repairs, employee observations and ten KB articles.
- [x] Automated Support only takes user-level drive fixes; policy and permission faults
      stay with technicians, and it never grants access.
- [x] Org migration plan covers drive mappings, cached GPO drives and monitored-device
      names/sites.

**Tests**: `tests/network-monitoring.test.ts` (6), `tests/file-shares.test.ts` (5),
`tests/access-requests.test.ts` (5), `tests/shares-end-to-end.test.ts` (the 17-step
demonstration).

- [ ] Metrics without a backing record (CPU/memory load, latency) are derived
      deterministically from real state (clients behind the server, hops, stopped or failing
      services) plus a small seeded per-minute variation, not measured.
- [ ] One file server is modeled with data volume D:; no DFS, offline files or VSS.
- [ ] No SNMP/WMI configuration screens; sensor types are fixed per target kind.

## 30. Public registration, isolated guest demos, automatic inactivity cleanup (Spring, V12)

Record: `docs/ACCOUNTS-AND-RETENTION.md`. Spring backend only (legacy is a single-user local tool). Backup before V12:
`<local-backups>/pre-guests-retention-pg/` (verified; developer environment fingerprint identical after).

**Registration and sessions**
- [x] Unique account per address, verification, bcrypt, sign-in/out, password reset, account deletion (existing; tests kept).
- [x] One private environment per account; never another account's (ownership checks + RLS; tested for guests too).
- [x] Sessions in PostgreSQL (Spring Session JDBC): survive backend restarts (tested live and in §28/§29).
- [x] Sessions end 7 days after sign-in however active; HttpOnly, SameSite=Lax, Secure in production, 7-day cookie.
- [x] Sign-out, revocation (epoch) and deletion remove sessions; an ended session never deletes an account.

**Guest demo**
- [x] "Try Guest Demo" on the landing/sign-in and registration pages; a new guest account + environment per click.
- [x] Signed straight into the simulator as the environment's administrator; GUEST shown on the platform page.
- [x] Nonintrusive 24-hour notice (sign-in/registration pages, desktop, platform page); "End the demo now".
- [x] Restricted: no extra/deleted/customized environments, no snapshots or reset, no account settings, no admin.
- [x] Proof of work, per-address and global hourly limits, live-demo cap, database-size ceiling, provisioning
      concurrency limit; generic "busy" answer without counts.
- [x] Deleted 24 h after creation with environment, snapshots, files, sessions, tokens, mail; never registered data.

**Inactivity policy**
- [x] Qualifying activity tracked in `last_activity_at` (UTC): sign-in, registration, successful state-changing
      requests. Polling, streams, heartbeat, automation, scheduled jobs, open tabs don't count.
- [x] Notice on sign-in and registration pages; account settings show email, last activity, policy, deletion date,
      delete option.
- [x] Reminder ~24 h before (verified address, mail configured); failures never block the cleanup.
- [x] Scheduled cleanup: lease (no overlap), row-locked re-check (no race with sign-in), sessions revoked, jobs stopped
      (DELETING + epoch), environment-scoped deletes, snapshot rows + durable file-deletion queue, anonymized account,
      address-free audit event; batch size; dry run; counts-only logs; resumes after interruption; idempotent.
- [x] Administrators, the developer account/environment, exempt and disabled accounts never deleted.
- [x] Existing accounts not subject until reviewed (`retention-review`); nothing deleted at deployment
      (dry run on the real database: 0).
- [x] The 52 pre-policy test accounts (51 harness accounts + 1 tombstone; no environments, snapshots or meaningful
      data) deleted by hand after a verified backup (`<local-backups>/pre-test-account-cleanup-pg/`). Review
      tool NOT applied: no existing account made subject to the policy. Developer account remains, exempt.

**Final improvements (before deployment)**
- [x] Guests never need the demo administrator's password: "Continue as the demo administrator" on `/login` and
      "Open the simulator" on the guest's platform page (`POST /api/v1/guest/resume-simulator`: own environment only,
      fresh random password server-side, re-enables a disabled admin, audited, 30/hour). No password form for guests.
- [x] Policy text verified verbatim on the sign-in and registration pages; account settings show the deletion date
      (= last qualifying activity + 7 days, checked in the browser walk-through).
- [x] SMTP: `docs/EMAIL.md` (OCI Email Delivery or any relay, DNS, failures), `deploy/mail-test.sh` /
      `run-tool.sh mail-test`; delivery of verification, reset, reminder and test mail proven against a local SMTP
      server (`MailDispatchIT`). No provider configured or bought.
- [x] After a backend restart, the scheduler removes an expired guest and an inactive trainee and finishes an
      interrupted deletion (§29 step 19, real scheduler, rehearsal stack).
