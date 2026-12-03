"use client";

import { useEffect, useState } from "react";
import EmployeePicker from "@/components/apps/asset-management/EmployeePicker";

interface Component {
  id: string;
  label: string;
  name: string;
  status: string;
  reading: string;
}

/** Hardware inventory as Intune reports it, and the primary user. */
export default function DeviceHardwareSummary({ deviceId, primaryUserId, onSetPrimaryUser }: { deviceId: string; primaryUserId: string | null; onSetPrimaryUser: (employeeId: string) => void }) {
  const [components, setComponents] = useState<Component[]>([]);
  const [picking, setPicking] = useState(false);
  useEffect(() => {
    let alive = true;
    fetch(`/api/devices/${deviceId}/hardware`).then((r) => (r.ok ? r.json() : null)).then((d) => alive && d && setComponents(d.hardware.components)).catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [deviceId, primaryUserId]);
  return (
    <div className="mb-4" data-testid="intune-hardware">
      <div className="mb-1 flex items-center gap-2">
        <p className="text-xs font-medium text-slate-500">Hardware inventory</p>
        <button onClick={() => setPicking((p) => !p)} data-testid="change-primary-user" className="ml-auto rounded border border-slate-300 px-2 py-0.5 text-[11px] hover:bg-slate-50">Change primary user</button>
      </div>
      {picking && (
        <div className="mb-2">
          <EmployeePicker
            onSelect={(id) => {
              setPicking(false);
              onSetPrimaryUser(id);
            }}
          />
        </div>
      )}
      <div className="grid gap-1 sm:grid-cols-2">
        {components.map((c) => (
          <div key={c.id} className="flex justify-between gap-2 rounded border border-slate-100 px-2 py-1 text-xs">
            <span className="truncate">{c.label}: {c.name}</span>
            <span className={c.status === "OK" ? "shrink-0 text-emerald-600" : "shrink-0 text-red-600"}>{c.status === "OK" ? "Healthy" : c.status.toLowerCase()}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
