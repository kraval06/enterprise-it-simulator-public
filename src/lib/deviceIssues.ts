import { org } from "@/lib/org";

/**
 * Software faults on one computer and the maintenance operations that fix them. An issue
 * kind has exactly one operation that clears it, so running the wrong one changes nothing
 * (and says so). Evidence goes to the device's event log when the fault is applied, and
 * the Reliability view shows what a technician would see, never the fix.
 */
export interface IssueKind {
  /** What the technician sees in Reliability / diagnostics. */
  symptom: string;
  source: string;
  eventId: number;
  level: "Error" | "Warning";
  event: string;
  op: string;
}

export const ISSUE_KINDS: Record<string, IssueKind> = {
  OUTLOOK_PROFILE: { symptom: "Outlook: profile load failed", source: "Outlook", eventId: 27, level: "Error", event: "Cannot start Microsoft Outlook. The set of folders cannot be opened: the profile's data file reference is invalid.", op: "outlook-new-profile" },
  OUTLOOK_ADDIN: { symptom: "Outlook: repeated crash in an add-in", source: "Application Error", eventId: 1000, level: "Error", event: "Faulting application OUTLOOK.EXE, faulting module RevenueReportAddin.dll, exception 0xc0000005.", op: "outlook-disable-addin" },
  OUTLOOK_CREDENTIALS: { symptom: "Outlook: repeated credential prompts", source: "AAD", eventId: 1098, level: "Warning", event: "Token broker: the cached token for outlook.office365.com is invalid (error 0xCAA50021). The saved credential doesn't match the current password.", op: "clear-credentials" },
  OUTLOOK_OST: { symptom: "Outlook: offline data file errors", source: "Outlook", eventId: 44, level: "Error", event: "Errors have been detected in the file outlook.ost. Synchronization stopped.", op: "outlook-rebuild-ost" },
  TEAMS_CACHE: { symptom: "Teams: local cache corrupted", source: "Microsoft Teams", eventId: 3010, level: "Error", event: "Teams failed to read its local cache (IndexedDB is corrupt); presence and chat aren't updating.", op: "teams-clear-cache" },
  TEAMS_CAMERA_PRIVACY: { symptom: "Camera access blocked for desktop apps", source: "CapabilityAccessManager", eventId: 2001, level: "Warning", event: "ms-teams.exe was denied access to the webcam: 'Let desktop apps access your camera' is turned off.", op: "allow-camera-access" },
  TEAMS_TOKEN: { symptom: "Teams: sign-in loop", source: "AAD", eventId: 1097, level: "Error", event: "Web Account Manager: the token cache for Teams can't be decrypted. Sign-in restarts every time.", op: "reset-web-account-manager" },
  ONEDRIVE_SYNC: { symptom: "OneDrive: sync stopped", source: "OneDrive", eventId: 6, level: "Warning", event: "OneDrive sync engine has stopped responding; 214 files are waiting to upload.", op: "onedrive-reset" },
  OFFICE_ACTIVATION: { symptom: "Microsoft 365 Apps: unlicensed product", source: "Office Software Protection", eventId: 1014, level: "Error", event: "Office activation failed: the activation token on this device is stale (0xC004F074).", op: "office-reactivate" },
  OFFICE_CORRUPT: { symptom: "Word and Excel crash at startup", source: "Application Error", eventId: 1000, level: "Error", event: "Faulting application WINWORD.EXE, faulting module mso40uiwin32client.dll. Office installation files fail verification.", op: "office-repair" },
  DISK_FULL: { symptom: "C: almost out of space", source: "srv", eventId: 2013, level: "Warning", event: "The C: disk is at or near capacity: 1.2 GB free. Temporary files and old Windows Update packages are using 38 GB.", op: "disk-cleanup" },
  STARTUP_BLOAT: { symptom: "Slow boot: too many startup apps", source: "Diagnostics-Performance", eventId: 100, level: "Warning", event: "Windows boot took 312 seconds. Eleven startup applications added 241 seconds of delay.", op: "disable-startup-apps" },
  RUNAWAY_PROCESS: { symptom: "One process using most of the CPU", source: "Resource-Exhaustion", eventId: 2004, level: "Warning", event: "SearchProtocolHost-style runaway: an indexer helper has held 96% CPU for 40 minutes. Rebuilding its catalog will stop it.", op: "rebuild-search-index" },
  SEARCH_INDEX: { symptom: "Windows Search returning nothing", source: "Windows Search Service", eventId: 3029, level: "Error", event: "The plug-in in Search.TripoliIndexer cannot be initialized. The search catalog is corrupt.", op: "rebuild-search-index" },
  TIME_SKEW: { symptom: "System clock 9 minutes off", source: "Time-Service", eventId: 129, level: "Warning", event: "NtpClient was unable to set a domain peer as a time source. The clock is 9 minutes ahead; Kerberos sign-ins fail above 5 minutes.", op: "time-resync" },
  TEMP_PROFILE: { symptom: "User signed in with a temporary profile", source: "User Profile Service", eventId: 1511, level: "Error", event: "Windows cannot find the local profile and is logging you on with a temporary profile. Changes will be lost at sign-out.", op: "repair-user-profile" },
  EXPLORER_EXTENSION: { symptom: "File Explorer keeps restarting", source: "Application Error", eventId: 1000, level: "Error", event: "Faulting application explorer.exe, faulting module LegacyShellExt64.dll (third-party shell extension).", op: "disable-shell-extension" },
  POWER_PLAN: { symptom: "Computer sleeps after one minute", source: "Kernel-Power", eventId: 42, level: "Warning", event: "The system is entering sleep. Reason: idle timeout. Active plan 'Kiosk Saver' sets sleep after 1 minute.", op: "reset-power-plan" },
  WU_CACHE: { symptom: "Windows Update fails with 0x80248007", source: "WindowsUpdateClient", eventId: 20, level: "Error", event: "Installation Failure: Windows failed to install an update with error 0x80248007. The SoftwareDistribution data store is damaged.", op: "reset-update-cache" },
  VPN_PROFILE: { symptom: "VPN profile missing", source: "RasClient", eventId: 20227, level: "Error", get event() {
      return `The user dialed a connection named ${org().hostnamePrefix}-VPN which has failed. The Intune-deployed VPN profile isn't present on this computer.`;
    }, op: "redeploy-vpn-profile" },
  MALWARE: { symptom: "Defender detection: unwanted program", source: "Windows Defender", eventId: 1116, level: "Error", event: "Microsoft Defender Antivirus has detected Trojan:Win32/Wacatac.B!ml in C:\\Users\\Public\\invoice_viewer.exe. No action has been taken yet.", op: "defender-full-scan" },
  CERT_STORE: { symptom: "Device certificate expired", source: "CertificateServicesClient", eventId: 64, level: "Warning", event: "The computer's Wi-Fi authentication certificate expired yesterday. 802.1X sign-in to the corporate network is failing.", op: "renew-device-certificate" },
};

export interface MaintenanceOp {
  id: string;
  label: string;
  description: string;
  group: "Microsoft 365" | "Windows" | "Security";
  /** Terminal spelling, where Windows has one. */
  command?: RegExp;
  needsNetwork?: boolean;
}

export const MAINTENANCE_OPS: MaintenanceOp[] = [
  { id: "outlook-new-profile", label: "Create a new Outlook profile", description: "Replaces the mail profile and points it at the mailbox again.", group: "Microsoft 365" },
  { id: "outlook-disable-addin", label: "Disable Outlook add-ins", description: "Starts Outlook without third-party COM add-ins.", group: "Microsoft 365" },
  { id: "outlook-rebuild-ost", label: "Rebuild the offline data file", description: "Deletes outlook.ost and downloads the mailbox again.", group: "Microsoft 365" },
  { id: "clear-credentials", label: "Clear saved Office credentials", description: "Removes MicrosoftOffice entries from Credential Manager.", group: "Microsoft 365", command: /^cmdkey\s+\/delete/i },
  { id: "teams-clear-cache", label: "Clear the Teams cache", description: "Removes the local Teams data folder; Teams rebuilds it at next launch.", group: "Microsoft 365" },
  { id: "reset-web-account-manager", label: "Reset Web Account Manager", description: "Clears the token broker cache used to sign in to Microsoft apps.", group: "Microsoft 365", command: /^dsregcmd\s+\/cleanupaccounts/i },
  { id: "onedrive-reset", label: "Reset OneDrive", description: "Restarts the sync engine and rebuilds its database.", group: "Microsoft 365", command: /^onedrive(\.exe)?\s+\/reset/i },
  { id: "office-reactivate", label: "Reactivate Microsoft 365 Apps", description: "Removes the stale activation token and activates against the user's license.", group: "Microsoft 365", needsNetwork: true },
  { id: "office-repair", label: "Quick Repair Microsoft 365 Apps", description: "Verifies and replaces damaged Office program files.", group: "Microsoft 365" },
  { id: "disk-cleanup", label: "Run Disk Cleanup", description: "Removes temporary files and superseded Windows Update packages.", group: "Windows", command: /^cleanmgr\b/i },
  { id: "disable-startup-apps", label: "Disable non-essential startup apps", get description() {
      return `Turns off startup entries that aren't part of the ${org().shortName} image.`;
    }, group: "Windows" },
  { id: "rebuild-search-index", label: "Rebuild the search index", description: "Stops the indexer, deletes its catalog and starts a new one.", group: "Windows" },
  { id: "time-resync", label: "Resynchronize the clock", description: "Forces the Windows Time service to sync with the domain hierarchy.", group: "Windows", command: /^w32tm\s+\/resync/i },
  { id: "repair-user-profile", label: "Repair the user profile", description: "Fixes the ProfileList registry entry so the user's real profile loads.", group: "Windows" },
  { id: "disable-shell-extension", label: "Disable third-party shell extensions", description: "Stops non-Microsoft extensions loading into File Explorer.", group: "Windows" },
  { id: "reset-power-plan", label: "Restore the default power plan", get description() {
      return `Applies ${org().shortName} Balanced and removes custom sleep settings.`;
    }, group: "Windows", command: /^powercfg\s+\/restoredefaultschemes/i },
  { id: "reset-update-cache", label: "Reset Windows Update components", description: "Renames SoftwareDistribution and catroot2 so they're rebuilt.", group: "Windows" },
  { id: "renew-device-certificate", label: "Renew the device certificate", description: "Requests a new computer certificate from the enterprise CA.", group: "Windows", command: /^certutil\s+-pulse/i },
  { id: "redeploy-vpn-profile", label: "Redeploy the VPN profile", get description() {
      return `Asks Intune to push the ${org().hostnamePrefix}-VPN configuration to this computer again.`;
    }, group: "Windows", needsNetwork: true },
  { id: "allow-camera-access", label: "Allow desktop apps to use the camera", description: "Turns on Settings > Privacy & security > Camera for desktop apps.", group: "Security" },
  { id: "defender-full-scan", label: "Run a full Defender scan", description: "Scans every file and quarantines what it finds.", group: "Security", command: /^(start-mpscan|mpcmdrun)\b/i },
];

export const opFor = (id: string) => MAINTENANCE_OPS.find((o) => o.id === id);
export const REGISTRY_PROXY_PATH = "HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
