"use client";

import { useEffect, useState } from "react";
import { Search, ShieldAlert, ShieldCheck, Ban, CheckCircle2 } from "lucide-react";
import type { EmployeeListItem } from "@/components/apps/employee-directory/types";
import EmployeeDetail from "@/components/apps/employee-directory/EmployeeDetail";
import { upnFor } from "@/lib/org";

export default function EntraUsersPanel() {
  const [employees, setEmployees] = useState<EmployeeListItem[]>([]);
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);

  async function load() {
    const params = new URLSearchParams();
    if (query) params.set("q", query);
    const res = await fetch(`/api/employees?${params.toString()}`);
    const data = await res.json();
    if (res.ok) setEmployees(data.employees);
  }

  useEffect(() => {
    const t = setTimeout(load, 250);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query]);

  if (selectedId) {
    return <EmployeeDetail employeeId={selectedId} onBack={() => setSelectedId(null)} onChanged={load} />;
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-2 border-b border-slate-200 bg-slate-50 px-4 py-2.5">
        <div className="flex h-8 flex-1 items-center gap-2 rounded border border-slate-300 bg-white px-2">
          <Search size={13} className="text-slate-400" />
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search Entra users" className="w-full text-xs outline-none" />
        </div>
      </div>
      <div className="mrta-scroll flex-1 overflow-auto">
        <table className="w-full border-collapse text-xs">
          <thead className="sticky top-0 bg-slate-100 text-left text-slate-600">
            <tr>
              <th className="px-3 py-2 font-medium">Name</th>
              <th className="px-3 py-2 font-medium">Username</th>
              <th className="px-3 py-2 font-medium">Sync status</th>
              <th className="px-3 py-2 font-medium">Sign-in</th>
              <th className="px-3 py-2 font-medium">MFA</th>
            </tr>
          </thead>
          <tbody>
            {employees.map((e) => (
              <tr key={e.id} onClick={() => setSelectedId(e.id)} className="cursor-pointer border-b border-slate-100 hover:bg-blue-50">
                <td className="px-3 py-1.5 font-medium text-slate-800">{e.displayName}</td>
                <td className="px-3 py-1.5 text-slate-500">{upnFor(e.username)}</td>
                <td className="px-3 py-1.5">
                  {e.entraSynced ? <span className="text-emerald-600">Synced</span> : <span className="text-amber-600">Pending</span>}
                </td>
                <td className="px-3 py-1.5">
                  {e.entraEnabled ? (
                    <span className="inline-flex items-center gap-1 text-emerald-600">
                      <CheckCircle2 size={11} /> Allowed
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 text-red-600">
                      <Ban size={11} /> Blocked
                    </span>
                  )}
                </td>
                <td className="px-3 py-1.5">
                  {e.entraMfaRegistered ? (
                    <span className="inline-flex items-center gap-1 text-emerald-600">
                      <ShieldCheck size={11} /> Registered
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 text-amber-600">
                      <ShieldAlert size={11} /> Not registered
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
