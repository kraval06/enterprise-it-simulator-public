"use client";

import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { useToastStore } from "@/store/toastStore";
import EmployeePicker from "@/components/apps/asset-management/EmployeePicker";
import { srv } from "@/lib/org";

export default function EnrollDevicePanel() {
  const [hostname, setHostname] = useState("");
  const [deviceType, setDeviceType] = useState<"WINDOWS_LAPTOP" | "WINDOWS_DESKTOP" | "WINDOWS_SERVER" | "TABLET" | "MOBILE">("WINDOWS_LAPTOP");
  const [organizationalUnitId, setOrganizationalUnitId] = useState("");
  const [employee, setEmployee] = useState<{ id: string; name: string } | null>(null);
  const [ous, setOus] = useState<{ id: string; path: string }[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const push = useToastStore((s) => s.push);

  useEffect(() => {
    fetch("/api/ous")
      .then((r) => r.json())
      .then((d) => setOus(d.ous ?? []));
  }, []);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (!hostname.trim()) {
      setError("Hostname is required.");
      return;
    }
    setSaving(true);
    const res = await fetch("/api/devices", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        hostname: hostname.trim(),
        deviceType,
        organizationalUnitId: organizationalUnitId || null,
        assignedEmployeeId: employee?.id ?? null,
      }),
    });
    const data = await res.json();
    setSaving(false);
    if (!res.ok) {
      setError(data.error ?? "Failed to enroll device");
      return;
    }
    push("success", `${data.device.hostname} enrolled and joined to the domain.`);
    setHostname("");
    setEmployee(null);
  }

  return (
    <div className="p-4">
      <p className="mb-4 text-xs text-slate-500">
        Creates a new domain-joined, Intune-enrolled computer object with the standard set of Windows services —
        appears immediately in Active Directory, the Intune Admin Center, and Remote Desktop.
      </p>
      <form onSubmit={handleSubmit} className="flex max-w-md flex-col gap-3 text-xs">
        <div>
          <label className="mb-1 block font-medium text-slate-600">Hostname</label>
          <input value={hostname} onChange={(e) => setHostname(e.target.value)} placeholder={`e.g. ${srv("LT9999")}`} className="w-full rounded border border-slate-300 px-2 py-1.5" />
        </div>
        <div>
          <label className="mb-1 block font-medium text-slate-600">Device type</label>
          <select value={deviceType} onChange={(e) => setDeviceType(e.target.value as typeof deviceType)} className="w-full rounded border border-slate-300 px-2 py-1.5">
            <option value="WINDOWS_LAPTOP">Windows Laptop</option>
            <option value="WINDOWS_DESKTOP">Windows Desktop</option>
            <option value="WINDOWS_SERVER">Windows Server</option>
            <option value="TABLET">Tablet</option>
            <option value="MOBILE">Mobile</option>
          </select>
        </div>
        <div>
          <label className="mb-1 block font-medium text-slate-600">Organizational unit</label>
          <select value={organizationalUnitId} onChange={(e) => setOrganizationalUnitId(e.target.value)} className="w-full rounded border border-slate-300 px-2 py-1.5">
            <option value="">— None —</option>
            {ous.map((o) => (
              <option key={o.id} value={o.id}>
                {o.path}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className="mb-1 block font-medium text-slate-600">Assign to employee (optional)</label>
          <EmployeePicker onSelect={(id, name) => setEmployee({ id, name })} />
        </div>
        {error && <p className="rounded bg-red-50 px-2 py-1.5 text-red-700">{error}</p>}
        <button type="submit" disabled={saving} className="flex items-center justify-center gap-1.5 rounded bg-blue-700 px-3 py-2 font-medium text-white disabled:opacity-60">
          {saving && <Loader2 size={12} className="animate-spin" />}
          Enroll device
        </button>
      </form>
    </div>
  );
}
