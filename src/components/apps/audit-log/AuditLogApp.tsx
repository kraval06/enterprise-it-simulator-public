"use client";

import { useEffect, useState } from "react";
import { ShieldAlert } from "lucide-react";

interface AuditEvent {
  id: string;
  timestamp: string;
  actorName: string;
  action: string;
  targetType: string;
  targetId: string | null;
  details: string | null;
  success: boolean;
}

export default function AuditLogApp() {
  const [events, setEvents] = useState<AuditEvent[]>([]);

  useEffect(() => {
    fetch("/api/audit")
      .then((r) => r.json())
      .then((d) => setEvents(d.events ?? []));
  }, []);

  return (
    <div className="flex h-full flex-col">
      <div className="border-b border-slate-200 bg-slate-50 px-4 py-2.5 text-xs text-slate-500">
        Every administrative action performed in this simulator is recorded here, including denied permission attempts.
      </div>
      <div className="mrta-scroll flex-1 overflow-auto">
        <table className="w-full border-collapse text-xs">
          <thead className="sticky top-0 bg-slate-100 text-left text-slate-600">
            <tr>
              <th className="px-3 py-2 font-medium">Time</th>
              <th className="px-3 py-2 font-medium">Actor</th>
              <th className="px-3 py-2 font-medium">Action</th>
              <th className="px-3 py-2 font-medium">Target</th>
              <th className="px-3 py-2 font-medium">Details</th>
            </tr>
          </thead>
          <tbody>
            {events.map((e) => (
              <tr key={e.id} className={`border-b border-slate-100 ${!e.success ? "bg-red-50" : ""}`}>
                <td className="px-3 py-1.5 text-slate-500">{new Date(e.timestamp).toLocaleString()}</td>
                <td className="px-3 py-1.5">{e.actorName}</td>
                <td className="px-3 py-1.5 font-medium">
                  {!e.success && <ShieldAlert size={11} className="mr-1 inline text-red-600" />}
                  {e.action.replaceAll("_", " ")}
                </td>
                <td className="px-3 py-1.5 text-slate-500">{e.targetType}</td>
                <td className="px-3 py-1.5 text-slate-600">{e.details}</td>
              </tr>
            ))}
            {events.length === 0 && (
              <tr>
                <td colSpan={5} className="px-3 py-8 text-center text-slate-400">
                  No audit events recorded yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
