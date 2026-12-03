"use client";

import { useEffect, useState } from "react";
import { X, Loader2 } from "lucide-react";
import { useToastStore } from "@/store/toastStore";
import { org } from "@/lib/org";

interface LookupItem {
  id: string;
  name?: string;
  displayName?: string;
  path?: string;
}

export default function NewEmployeeModal({ onClose, onCreated }: { onClose: () => void; onCreated: () => void }) {
  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [jobTitle, setJobTitle] = useState("");
  const [officeLocation, setOfficeLocation] = useState(`${org().shortName} Headquarters`);
  const [phoneExtension, setPhoneExtension] = useState("");
  const [departmentId, setDepartmentId] = useState("");
  const [organizationalUnitId, setOrganizationalUnitId] = useState("");
  const [departments, setDepartments] = useState<LookupItem[]>([]);
  const [ous, setOus] = useState<LookupItem[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const push = useToastStore((s) => s.push);

  useEffect(() => {
    fetch("/api/departments")
      .then((r) => r.json())
      .then((d) => setDepartments(d.departments ?? []));
    fetch("/api/ous")
      .then((r) => r.json())
      .then((d) => setOus(d.ous ?? []));
  }, []);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (!firstName || !lastName || !jobTitle) {
      setError("First name, last name, and job title are required.");
      return;
    }
    setSaving(true);
    const res = await fetch("/api/employees", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        firstName,
        lastName,
        jobTitle,
        officeLocation,
        phoneExtension,
        departmentId: departmentId || null,
        organizationalUnitId: organizationalUnitId || null,
      }),
    });
    const data = await res.json();
    setSaving(false);
    if (!res.ok) {
      setError(data.error ?? "Failed to create employee");
      push("error", data.error ?? "Failed to create employee");
      return;
    }
    onCreated();
  }

  return (
    <div className="absolute inset-0 z-50 flex items-center justify-center bg-black/30">
      <div className="w-[440px] rounded-lg bg-white p-5 shadow-2xl">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-slate-800">New Active Directory User</h2>
          <button onClick={onClose} className="rounded p-1 hover:bg-slate-100">
            <X size={16} />
          </button>
        </div>
        <form onSubmit={handleSubmit} className="flex flex-col gap-3 text-xs">
          <div className="grid grid-cols-2 gap-3">
            <LabeledInput label="First name" value={firstName} onChange={setFirstName} />
            <LabeledInput label="Last name" value={lastName} onChange={setLastName} />
          </div>
          <LabeledInput label="Job title" value={jobTitle} onChange={setJobTitle} />
          <div className="grid grid-cols-2 gap-3">
            <LabeledInput label="Office location" value={officeLocation} onChange={setOfficeLocation} />
            <LabeledInput label="Phone extension" value={phoneExtension} onChange={setPhoneExtension} placeholder="4-digit ext." />
          </div>
          <div>
            <label className="mb-1 block font-medium text-slate-600">Department</label>
            <select
              value={departmentId}
              onChange={(e) => setDepartmentId(e.target.value)}
              className="w-full rounded border border-slate-300 px-2 py-1.5 outline-none focus:border-blue-600"
            >
              <option value="">— None —</option>
              {departments.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="mb-1 block font-medium text-slate-600">Organizational Unit</label>
            <select
              value={organizationalUnitId}
              onChange={(e) => setOrganizationalUnitId(e.target.value)}
              className="w-full rounded border border-slate-300 px-2 py-1.5 outline-none focus:border-blue-600"
            >
              <option value="">— None —</option>
              {ous.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.path}
                </option>
              ))}
            </select>
          </div>
          {error && <p className="rounded bg-red-50 px-2 py-1.5 text-red-700">{error}</p>}
          <div className="mt-2 flex justify-end gap-2">
            <button type="button" onClick={onClose} className="rounded px-3 py-1.5 text-slate-600 hover:bg-slate-100">
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="flex items-center gap-1.5 rounded bg-blue-700 px-3 py-1.5 font-medium text-white hover:bg-blue-800 disabled:opacity-60"
            >
              {saving && <Loader2 size={12} className="animate-spin" />}
              Create account
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function LabeledInput({
  label,
  value,
  onChange,
  placeholder,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
}) {
  return (
    <div>
      <label className="mb-1 block font-medium text-slate-600">{label}</label>
      <input
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className="w-full rounded border border-slate-300 px-2 py-1.5 outline-none focus:border-blue-600"
      />
    </div>
  );
}
