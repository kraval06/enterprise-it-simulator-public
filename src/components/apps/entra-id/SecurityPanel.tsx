"use client";

import { useEffect, useState } from "react";
import { ShieldAlert, Ban } from "lucide-react";
import type { EmployeeListItem } from "@/components/apps/employee-directory/types";
import EmployeeDetail from "@/components/apps/employee-directory/EmployeeDetail";

export default function SecurityPanel() {
  const [employees, setEmployees] = useState<EmployeeListItem[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  async function load() {
    const res = await fetch("/api/employees");
    const data = await res.json();
    if (res.ok) setEmployees(data.employees);
  }

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional fetch on mount
    load();
  }, []);

  if (selectedId) {
    return <EmployeeDetail employeeId={selectedId} onBack={() => setSelectedId(null)} onChanged={load} />;
  }

  const mfaGap = employees.filter((e) => !e.entraMfaRegistered && e.adEnabled);
  const blocked = employees.filter((e) => e.entraSignInBlocked);

  return (
    <div className="mrta-scroll h-full overflow-auto p-4 text-sm">
      <p className="mb-4 rounded border border-slate-200 bg-slate-50 p-3 text-xs text-slate-600">
        Conditional Access and MFA registration are simulated per employee on the <code>Employee</code> record
        (<code>entraMfaRegistered</code>, <code>entraSignInBlocked</code>). This triage view surfaces employees who
        need attention; open an employee&rsquo;s Entra ID tab to act on them.
      </p>

      <div className="mb-6">
        <h3 className="mb-2 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-amber-700">
          <ShieldAlert size={13} /> Active accounts without MFA registered ({mfaGap.length})
        </h3>
        <table className="w-full border-collapse text-xs">
          <tbody>
            {mfaGap.map((e) => (
              <tr key={e.id} onClick={() => setSelectedId(e.id)} className="cursor-pointer border-b border-slate-100 hover:bg-amber-50">
                <td className="px-2 py-1.5 font-medium text-slate-800">{e.displayName}</td>
                <td className="px-2 py-1.5 text-slate-500">{e.jobTitle}</td>
                <td className="px-2 py-1.5 text-slate-500">{e.department?.name ?? "—"}</td>
              </tr>
            ))}
            {mfaGap.length === 0 && (
              <tr>
                <td className="px-2 py-3 text-slate-400">All active accounts have MFA registered.</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <div>
        <h3 className="mb-2 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-red-700">
          <Ban size={13} /> Blocked by Conditional Access ({blocked.length})
        </h3>
        <table className="w-full border-collapse text-xs">
          <tbody>
            {blocked.map((e) => (
              <tr key={e.id} onClick={() => setSelectedId(e.id)} className="cursor-pointer border-b border-slate-100 hover:bg-red-50">
                <td className="px-2 py-1.5 font-medium text-slate-800">{e.displayName}</td>
                <td className="px-2 py-1.5 text-slate-500">{e.jobTitle}</td>
                <td className="px-2 py-1.5 text-slate-500">{e.department?.name ?? "—"}</td>
              </tr>
            ))}
            {blocked.length === 0 && (
              <tr>
                <td className="px-2 py-3 text-slate-400">No employees are currently blocked.</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
