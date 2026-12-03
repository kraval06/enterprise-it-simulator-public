import type { AppId } from "@/store/windowStore";

/**
 * Plain metadata for every simulator app — ids, titles, search keywords/aliases,
 * preferred restored-window size. No React here, so it's importable from Node tests.
 * appRegistry.tsx joins each entry with its icon and render function to form the one
 * APP_REGISTRY that desktop icons, the Start menu, and Start menu search all use.
 */
export interface AppMeta {
  id: AppId;
  title: string;
  /** Extra search terms/aliases for Start menu search (e.g. "aduc", "tickets"). */
  keywords: string[];
  width?: number;
  height?: number;
}

export const APP_CATALOG: AppMeta[] = [
  {
    id: "employee-directory",
    title: "Employee Directory",
    keywords: ["employees", "people", "staff", "users", "hr", "directory", "phone", "org chart"],
    width: 1080,
    height: 660,
  },
  {
    id: "service-desk",
    title: "Service Desk",
    keywords: ["tickets", "incidents", "requests", "helpdesk", "help desk", "itsm", "queue", "sla"],
    width: 1150,
    height: 680,
  },
  {
    id: "audit-log",
    title: "Administrator Audit Log",
    keywords: ["audit", "logs", "history", "events", "activity"],
    width: 860,
    height: 560,
  },
  {
    id: "active-directory",
    title: "Active Directory Users and Computers",
    keywords: ["aduc", "ad", "users", "computers", "ou", "organizational units", "groups", "gpo", "group policy", "domain", "unlock"],
    width: 1100,
    height: 680,
  },
  {
    id: "entra-id",
    title: "Microsoft Entra Admin Center",
    keywords: ["entra", "azure ad", "aad", "cloud identity", "mfa", "sign-in logs", "conditional access", "m365"],
    width: 1050,
    height: 660,
  },
  {
    id: "intune",
    title: "Microsoft Intune Admin Center",
    keywords: ["devices", "mdm", "endpoint", "compliance", "bitlocker", "apps", "policies", "endpoint manager"],
    width: 1080,
    height: 680,
  },
  {
    id: "asset-management",
    title: "IT Asset Management",
    keywords: ["assets", "hardware", "inventory", "laptops", "cmdb", "check out"],
    width: 1080,
    height: 660,
  },
  {
    id: "knowledge-base",
    title: "IT Knowledge Base",
    keywords: ["kb", "articles", "docs", "documentation", "how-to", "procedures"],
    width: 980,
    height: 640,
  },
  {
    id: "powershell",
    title: "Windows PowerShell",
    keywords: ["ps", "pwsh", "shell", "terminal", "cli", "cmdlet", "script"],
    width: 820,
    height: 480,
  },
  {
    id: "cmd",
    title: "Command Prompt",
    keywords: ["cmd", "command prompt", "terminal", "console", "dos", "cli"],
    width: 820,
    height: 480,
  },
  {
    id: "remote-desktop",
    title: "Remote Desktop Connection",
    keywords: ["rdp", "mstsc", "remote", "settings", "windows settings", "windows update", "services", "event viewer", "firewall", "device manager"],
    width: 980,
    height: 640,
  },
  {
    id: "network-admin",
    title: "Network Administration",
    keywords: ["network", "dns", "dhcp", "switches", "routers", "vpn", "infrastructure"],
    width: 900,
    height: 620,
  },
  {
    id: "printer-management",
    title: "Printer Management",
    keywords: ["printers", "print", "spooler", "print queue", "drivers"],
    width: 1000,
    height: 560,
  },
  {
    id: "network-monitor",
    title: "Network Monitoring",
    keywords: ["monitoring", "sensors", "alerts", "alarms", "uptime", "availability", "ping", "topology", "nms", "dashboard", "outage"],
    width: 1150,
    height: 700,
  },
  {
    id: "file-server-manager",
    title: "File Server Manager",
    keywords: ["file server", "shares", "smb", "ntfs", "permissions", "acl", "quota", "storage", "disk", "unc", "dns record"],
    width: 1100,
    height: 680,
  },
  {
    id: "training",
    title: "Help Desk Training",
    keywords: ["training", "scenarios", "learn", "practice", "labs"],
    width: 760,
    height: 600,
  },
  {
    id: "admin-panel",
    title: "Administrator Control Panel",
    keywords: ["admin", "control panel", "admin control panel", "portal accounts", "self-service", "operators", "accounts", "reset", "ticket generator", "enroll"],
    width: 760,
    height: 560,
  },
];
