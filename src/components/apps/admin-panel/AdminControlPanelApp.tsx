"use client";

import { useState } from "react";
import { ShieldAlert } from "lucide-react";
import OperatorsPanel from "./OperatorsPanel";
import EnrollDevicePanel from "./EnrollDevicePanel";
import OrgResetPanel from "./OrgResetPanel";
import TicketGeneratorPanel from "./TicketGeneratorPanel";
import PortalAccountsPanel from "./PortalAccountsPanel";
import RequesterPolicyPanel from "./RequesterPolicyPanel";
import { useOperator } from "@/components/desktop/OperatorContext";

const TABS = [
  { id: "operators", label: "Operator Accounts" },
  { id: "portal", label: "Portal Accounts" },
  { id: "device", label: "Enroll Device" },
  { id: "tickets", label: "Incoming Tickets" },
  { id: "reset", label: "Reset Organization" },
] as const;

export default function AdminControlPanelApp() {
  const [tab, setTab] = useState<(typeof TABS)[number]["id"]>("operators");
  const operator = useOperator();

  if (operator.role !== "ADMIN") {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 text-center text-slate-500">
        <ShieldAlert size={32} className="text-amber-500" />
        <p className="text-sm font-medium text-slate-700">Administrator access required</p>
        <p className="max-w-xs text-xs">This console is restricted to the ADMIN role. Sign in as an administrator to manage operators, enroll devices, or reset the organization.</p>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex gap-1 border-b border-slate-200 bg-slate-50 px-4 pt-2 text-xs">
        {TABS.map((t) => (
          <button
            key={t.id}
            onClick={() => setTab(t.id)}
            className={`rounded-t px-3 py-1.5 font-medium ${tab === t.id ? "border-b-2 border-blue-700 bg-white text-blue-700" : "text-slate-500 hover:text-slate-700"}`}
          >
            {t.label}
          </button>
        ))}
      </div>
      <div className="mrta-scroll flex-1 overflow-auto">
        {tab === "operators" && <OperatorsPanel />}
        {tab === "portal" && <PortalAccountsPanel />}
        {tab === "device" && <EnrollDevicePanel />}
        {tab === "tickets" && (
          <>
            <RequesterPolicyPanel />
            <TicketGeneratorPanel />
          </>
        )}
        {tab === "reset" && <OrgResetPanel />}
      </div>
    </div>
  );
}
