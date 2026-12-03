"use client";

import { useState } from "react";
import EntraUsersPanel from "./EntraUsersPanel";
import SignInLogsPanel from "./SignInLogsPanel";
import SecurityPanel from "./SecurityPanel";
import { RolesPanel, EnterpriseAppsPanel, EntraDevicesPanel } from "./EntraAdminPanels";

import MailboxesPanel from "./MailboxesPanel";

const TABS = [
  { id: "users", label: "Users" },
  { id: "devices", label: "Devices" },
  { id: "roles", label: "Roles and administrators" },
  { id: "apps", label: "Enterprise applications" },
  { id: "mailboxes", label: "Mailboxes" },
  { id: "signins", label: "Sign-in Logs" },
  { id: "security", label: "Security (MFA / Conditional Access)" },
] as const;

export default function EntraIdApp() {
  const [tab, setTab] = useState<(typeof TABS)[number]["id"]>("users");

  return (
    <div className="flex h-full flex-col">
      <div className="flex gap-1 border-b border-slate-200 bg-slate-50 px-4 pt-2 text-xs">
        {TABS.map((t) => (
          <button
            key={t.id}
            onClick={() => setTab(t.id)}
            className={`rounded-t px-3 py-1.5 font-medium ${
              tab === t.id ? "border-b-2 border-blue-700 bg-white text-blue-700" : "text-slate-500 hover:text-slate-700"
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>
      <div className="flex-1 overflow-hidden">
        {tab === "users" && <EntraUsersPanel />}
        {tab === "devices" && <EntraDevicesPanel />}
        {tab === "roles" && <RolesPanel />}
        {tab === "apps" && <EnterpriseAppsPanel />}
        {tab === "mailboxes" && <MailboxesPanel />}
        {tab === "signins" && <SignInLogsPanel />}
        {tab === "security" && <SecurityPanel />}
      </div>
    </div>
  );
}
