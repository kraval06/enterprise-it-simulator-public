"use client";

import { useEffect, useState } from "react";
import { Search } from "lucide-react";

interface SignInLogRow {
  id: string;
  timestamp: string;
  application: string;
  ipAddress: string;
  location: string;
  result: string;
  failureReason: string | null;
  mfaUsed: boolean;
  employee: { id: string; displayName: string; username: string };
}

export default function SignInLogsPanel() {
  const [logs, setLogs] = useState<SignInLogRow[]>([]);
  const [query, setQuery] = useState("");
  const [result, setResult] = useState("");

  async function load() {
    const params = new URLSearchParams();
    if (query) params.set("q", query);
    if (result) params.set("result", result);
    const res = await fetch(`/api/sign-in-logs?${params.toString()}`);
    const data = await res.json();
    if (res.ok) setLogs(data.logs);
  }

  useEffect(() => {
    const t = setTimeout(load, 250);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, result]);

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-2 border-b border-slate-200 bg-slate-50 px-4 py-2.5">
        <div className="flex h-8 flex-1 items-center gap-2 rounded border border-slate-300 bg-white px-2">
          <Search size={13} className="text-slate-400" />
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search by employee, application, or location" className="w-full text-xs outline-none" />
        </div>
        <select value={result} onChange={(e) => setResult(e.target.value)} className="h-8 rounded border border-slate-300 px-2 text-xs">
          <option value="">All results</option>
          <option value="Success">Success</option>
          <option value="Failure">Failure</option>
        </select>
      </div>
      <div className="mrta-scroll flex-1 overflow-auto">
        <table className="w-full border-collapse text-xs">
          <thead className="sticky top-0 bg-slate-100 text-left text-slate-600">
            <tr>
              <th className="px-3 py-2 font-medium">Time</th>
              <th className="px-3 py-2 font-medium">User</th>
              <th className="px-3 py-2 font-medium">Application</th>
              <th className="px-3 py-2 font-medium">Location</th>
              <th className="px-3 py-2 font-medium">MFA</th>
              <th className="px-3 py-2 font-medium">Result</th>
            </tr>
          </thead>
          <tbody>
            {logs.map((l) => (
              <tr key={l.id} className="border-b border-slate-100">
                <td className="px-3 py-1.5 text-slate-500">{new Date(l.timestamp).toLocaleString()}</td>
                <td className="px-3 py-1.5 font-medium text-slate-800">{l.employee.displayName}</td>
                <td className="px-3 py-1.5 text-slate-600">{l.application}</td>
                <td className="px-3 py-1.5 text-slate-500">
                  {l.location} <span className="text-slate-400">({l.ipAddress})</span>
                </td>
                <td className="px-3 py-1.5">{l.mfaUsed ? "Yes" : "No"}</td>
                <td className="px-3 py-1.5">
                  <span className={l.result === "Success" ? "text-emerald-600" : "text-red-600"}>
                    {l.result}
                    {l.failureReason ? ` — ${l.failureReason}` : ""}
                  </span>
                </td>
              </tr>
            ))}
            {logs.length === 0 && (
              <tr>
                <td colSpan={6} className="px-3 py-8 text-center text-slate-400">
                  No sign-in activity recorded.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
