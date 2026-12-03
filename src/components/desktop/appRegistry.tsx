import { ShieldCheck } from "lucide-react";
import { APP_ICONS, type IconProps } from "@/components/icons/appIcons";
import { useWindowStore, type AppId } from "@/store/windowStore";
import EmployeeDirectoryApp from "@/components/apps/employee-directory/EmployeeDirectoryApp";
import ServiceDeskApp from "@/components/apps/service-desk/ServiceDeskApp";
import AuditLogApp from "@/components/apps/audit-log/AuditLogApp";
import AssetManagementApp from "@/components/apps/asset-management/AssetManagementApp";
import ActiveDirectoryApp from "@/components/apps/active-directory/ActiveDirectoryApp";
import EntraIdApp from "@/components/apps/entra-id/EntraIdApp";
import IntuneApp from "@/components/apps/intune/IntuneApp";
import RemoteDesktopApp from "@/components/apps/remote-desktop/RemoteDesktopApp";
import TerminalApp from "@/components/apps/terminal/TerminalApp";
import NetworkAdminApp from "@/components/apps/network-admin/NetworkAdminApp";
import PrinterManagementApp from "@/components/apps/printer-management/PrinterManagementApp";
import NetworkMonitorApp from "@/components/apps/network-monitor/NetworkMonitorApp";
import FileServerManagerApp from "@/components/apps/file-server-manager/FileServerManagerApp";
import KnowledgeBaseApp from "@/components/apps/knowledge-base/KnowledgeBaseApp";
import TrainingApp from "@/components/apps/training/TrainingApp";
import AdminControlPanelApp from "@/components/apps/admin-panel/AdminControlPanelApp";
import { APP_CATALOG, type AppMeta } from "@/components/desktop/appCatalog";

/**
 * The single application registry. Desktop shortcuts, the Start menu's pinned grid,
 * Start menu search results, and the taskbar all read app definitions from here and
 * launch through `launchApp()` below, so every entry point opens an app identically.
 */
export interface AppDefinition extends AppMeta {
  /** From the shared icon set (src/components/icons/appIcons.tsx); colourful, no tint needed. */
  icon: React.ComponentType<IconProps>;
  render: () => React.ReactNode;
}

const APP_UI: Record<AppId, Pick<AppDefinition, "icon" | "render">> = {
  "employee-directory": { icon: APP_ICONS["employee-directory"], render: () => <EmployeeDirectoryApp /> },
  "service-desk": { icon: APP_ICONS["service-desk"], render: () => <ServiceDeskApp /> },
  "audit-log": { icon: APP_ICONS["audit-log"], render: () => <AuditLogApp /> },
  "active-directory": { icon: APP_ICONS["active-directory"], render: () => <ActiveDirectoryApp /> },
  "entra-id": { icon: APP_ICONS["entra-id"], render: () => <EntraIdApp /> },
  intune: { icon: APP_ICONS.intune, render: () => <IntuneApp /> },
  "asset-management": { icon: APP_ICONS["asset-management"], render: () => <AssetManagementApp /> },
  "knowledge-base": { icon: APP_ICONS["knowledge-base"], render: () => <KnowledgeBaseApp /> },
  powershell: { icon: APP_ICONS.powershell, render: () => <TerminalApp mode="powershell" /> },
  cmd: { icon: APP_ICONS.cmd, render: () => <TerminalApp mode="cmd" /> },
  "remote-desktop": { icon: APP_ICONS["remote-desktop"], render: () => <RemoteDesktopApp /> },
  "network-admin": { icon: APP_ICONS["network-admin"], render: () => <NetworkAdminApp /> },
  "printer-management": { icon: APP_ICONS["printer-management"], render: () => <PrinterManagementApp /> },
  "network-monitor": { icon: APP_ICONS["network-monitor"], render: () => <NetworkMonitorApp /> },
  "file-server-manager": { icon: APP_ICONS["file-server-manager"], render: () => <FileServerManagerApp /> },
  training: { icon: APP_ICONS.training, render: () => <TrainingApp /> },
  "admin-panel": { icon: APP_ICONS["admin-panel"], render: () => <AdminControlPanelApp /> },
};

export const APP_REGISTRY: AppDefinition[] = APP_CATALOG.map((meta) => ({ ...meta, ...APP_UI[meta.id] }));

export function getAppDefinition(id: AppId): AppDefinition {
  const def = APP_REGISTRY.find((a) => a.id === id);
  if (!def) throw new Error(`Unknown appId: ${id}`);
  return def;
}

/** The one launch handler every entry point uses (desktop icon, Start menu, search
 * result). Single-instance: if the app is already open — even minimized — it's brought
 * to the foreground rather than duplicated (see windowStore.openApp). Also closes the
 * Start menu. */
export function launchApp(id: AppId) {
  const app = getAppDefinition(id);
  useWindowStore.getState().openApp(app.id, app.title, { width: app.width, height: app.height });
}

export { ShieldCheck };
