"use client";

import { useState } from "react";
import OrganizationalUnitsPanel from "./OrganizationalUnitsPanel";
import GroupsPanel from "./GroupsPanel";
import GroupPolicyPanel from "./GroupPolicyPanel";

const TABS = [
  { id: "ous", label: "Organizational Units & Computers" },
  { id: "groups", label: "Security Groups" },
  { id: "gpo", label: "Group Policy" },
] as const;

export default function ActiveDirectoryApp() {
  const [tab, setTab] = useState<(typeof TABS)[number]["id"]>("ous");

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
        {tab === "ous" && <OrganizationalUnitsPanel />}
        {tab === "groups" && <GroupsPanel />}
        {tab === "gpo" && <GroupPolicyPanel />}
      </div>
    </div>
  );
}
