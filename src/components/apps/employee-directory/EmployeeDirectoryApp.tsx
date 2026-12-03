"use client";

import { useEffect, useMemo, useState } from "react";
import { Search, UserPlus, BadgePlus, Lock, LockOpen, Ban, CheckCircle2 } from "lucide-react";
import type { EmployeeListItem } from "./types";
import EmployeeDetail from "./EmployeeDetail";
import NewEmployeeModal from "./NewEmployeeModal";
import OnboardingWizard from "./OnboardingWizard";
import { useToastStore } from "@/store/toastStore";

export default function EmployeeDirectoryApp() {
  const [employees, setEmployees] = useState<EmployeeListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [showNew, setShowNew] = useState(false);
  const [showOnboard, setShowOnboard] = useState(false);
  const push = useToastStore((s) => s.push);

  async function load() {
    setLoading(true);
    const params = new URLSearchParams();
    if (query) params.set("q", query);
    const res = await fetch(`/api/employees?${params.toString()}`);
    const data = await res.json();
    if (res.ok) setEmployees(data.employees);
    setLoading(false);
  }

  useEffect(() => {
    const t = setTimeout(load, 250);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query]);

  const selected = useMemo(() => employees.find((e) => e.id === selectedId) ?? null, [employees, selectedId]);

  if (selectedId) {
    return (
      <EmployeeDetail
        employeeId={selectedId}
        onBack={() => setSelectedId(null)}
        onChanged={() => {
          load();
        }}
      />
    );
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-2 border-b border-slate-200 bg-slate-50 px-4 py-2.5">
        <div className="flex h-8 flex-1 items-center gap-2 rounded border border-slate-300 bg-white px-2">
          <Search size={14} className="text-slate-400" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search by name, username, email, employee ID, or title"
            className="w-full text-xs outline-none"
          />
        </div>
        <button
          onClick={() => setShowNew(true)}
          className="flex items-center gap-1.5 rounded bg-blue-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-800"
        >
          <UserPlus size={13} /> New Employee
        </button>
        <button
          onClick={() => setShowOnboard(true)}
          className="flex items-center gap-1.5 rounded border border-blue-700 px-3 py-1.5 text-xs font-medium text-blue-700 hover:bg-blue-50"
        >
          <BadgePlus size={13} /> Onboard new hire
        </button>
      </div>

      <div className="mrta-scroll flex-1 overflow-auto">
        <table className="w-full border-collapse text-xs">
          <thead className="sticky top-0 bg-slate-100 text-left text-slate-600">
            <tr>
              <th className="px-3 py-2 font-medium">Name</th>
              <th className="px-3 py-2 font-medium">Username</th>
              <th className="px-3 py-2 font-medium">Title</th>
              <th className="px-3 py-2 font-medium">Department</th>
              <th className="px-3 py-2 font-medium">Status</th>
              <th className="px-3 py-2 font-medium">AD</th>
              <th className="px-3 py-2 font-medium">Entra</th>
              <th className="px-3 py-2 font-medium">Devices</th>
              <th className="px-3 py-2 font-medium">Tickets</th>
            </tr>
          </thead>
          <tbody>
            {employees.map((e) => (
              <tr
                key={e.id}
                onClick={() => setSelectedId(e.id)}
                className="cursor-pointer border-b border-slate-100 hover:bg-blue-50"
              >
                <td className="px-3 py-1.5 font-medium text-slate-800">{e.displayName}</td>
                <td className="px-3 py-1.5 text-slate-500">{e.username}</td>
                <td className="px-3 py-1.5 text-slate-600">{e.jobTitle}</td>
                <td className="px-3 py-1.5 text-slate-600">{e.department?.name ?? "—"}</td>
                <td className="px-3 py-1.5">
                  <StatusPill status={e.employmentStatus} />
                </td>
                <td className="px-3 py-1.5">
                  {e.adLockedOut ? (
                    <span className="inline-flex items-center gap-1 text-red-600">
                      <Lock size={11} /> Locked
                    </span>
                  ) : e.adEnabled ? (
                    <span className="inline-flex items-center gap-1 text-emerald-600">
                      <CheckCircle2 size={11} /> Enabled
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 text-slate-400">
                      <Ban size={11} /> Disabled
                    </span>
                  )}
                </td>
                <td className="px-3 py-1.5">
                  {e.entraSynced ? (
                    e.entraEnabled ? (
                      <span className="inline-flex items-center gap-1 text-emerald-600">
                        <LockOpen size={11} /> Synced
                      </span>
                    ) : (
                      <span className="text-slate-400">Synced (disabled)</span>
                    )
                  ) : (
                    <span className="text-amber-600">Pending sync</span>
                  )}
                </td>
                <td className="px-3 py-1.5 text-slate-600">{e._count.devices}</td>
                <td className="px-3 py-1.5 text-slate-600">{e._count.ticketsRequested}</td>
              </tr>
            ))}
            {!loading && employees.length === 0 && (
              <tr>
                <td colSpan={9} className="px-3 py-8 text-center text-slate-400">
                  No employees match this search.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <div className="border-t border-slate-200 bg-slate-50 px-4 py-1.5 text-[11px] text-slate-500">
        {loading ? "Loading…" : `${employees.length} employee${employees.length === 1 ? "" : "s"}`} · {selected?.displayName ?? ""}
      </div>

      {showOnboard && <OnboardingWizard onClose={() => setShowOnboard(false)} onDone={load} />}

      {showNew && (
        <NewEmployeeModal
          onClose={() => setShowNew(false)}
          onCreated={() => {
            setShowNew(false);
            push("success", "Employee created in Active Directory and synchronized to Entra ID.");
            load();
          }}
        />
      )}
    </div>
  );
}

function StatusPill({ status }: { status: string }) {
  const styles: Record<string, string> = {
    ACTIVE: "bg-emerald-100 text-emerald-700",
    ON_LEAVE: "bg-amber-100 text-amber-700",
    TERMINATED: "bg-slate-200 text-slate-600",
  };
  return <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${styles[status]}`}>{status.replace("_", " ")}</span>;
}
