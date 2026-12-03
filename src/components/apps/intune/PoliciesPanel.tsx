"use client";

import { useEffect, useState } from "react";
import { Plus, X, Loader2, Save } from "lucide-react";
import { useToastStore } from "@/store/toastStore";

interface Policy {
  id: string;
  name: string;
  type: string;
  description: string | null;
  settingsJson: string;
  assignedGroup: string | null;
}

const POLICY_TYPES = ["BITLOCKER", "DEFENDER", "FIREWALL", "WINDOWS_UPDATE", "PASSWORD", "DEVICE_COMPLIANCE", "APP_INSTALL", "SECURITY_BASELINE"];

export default function PoliciesPanel() {
  const [policies, setPolicies] = useState<Policy[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editedSettings, setEditedSettings] = useState("");
  const [showNew, setShowNew] = useState(false);
  const [saving, setSaving] = useState(false);
  const push = useToastStore((s) => s.push);

  async function load() {
    const res = await fetch("/api/configuration-policies");
    const data = await res.json();
    if (res.ok) setPolicies(data.policies);
  }

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional fetch on mount
    load();
  }, []);

  const selected = policies.find((p) => p.id === selectedId) ?? null;

  function select(p: Policy) {
    setSelectedId(p.id);
    setEditedSettings(JSON.stringify(JSON.parse(p.settingsJson), null, 2));
  }

  async function saveSettings() {
    if (!selected) return;
    setSaving(true);
    const res = await fetch(`/api/configuration-policies/${selected.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ settings: editedSettings }),
    });
    const data = await res.json();
    setSaving(false);
    if (!res.ok) {
      push("error", data.error ?? "Failed to save policy");
      return;
    }
    push("success", `${data.policy.name} updated. Devices will pick up the new rule on their next sync.`);
    await load();
  }

  return (
    <div className="flex h-full">
      <div className="mrta-scroll w-72 shrink-0 overflow-auto border-r border-slate-200 bg-slate-50">
        <div className="flex items-center justify-between border-b border-slate-200 p-2">
          <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Configuration Policies</p>
          <button onClick={() => setShowNew(true)} className="rounded p-1 hover:bg-slate-200">
            <Plus size={13} />
          </button>
        </div>
        {policies.map((p) => (
          <button
            key={p.id}
            onClick={() => select(p)}
            className={`block w-full border-b border-slate-100 px-3 py-2 text-left text-xs ${selectedId === p.id ? "bg-blue-100" : "hover:bg-slate-100"}`}
          >
            <p className="font-medium text-slate-800">{p.name}</p>
            <p className="text-slate-500">{p.type.replaceAll("_", " ")}</p>
          </button>
        ))}
      </div>
      <div className="mrta-scroll flex-1 overflow-auto p-4">
        {!selected ? (
          <div className="flex h-full items-center justify-center text-sm text-slate-400">Select a policy to view and edit its settings</div>
        ) : (
          <div className="text-sm">
            <h2 className="mb-1 font-semibold text-slate-800">{selected.name}</h2>
            <p className="mb-1 text-xs text-slate-500">
              Type: {selected.type.replaceAll("_", " ")} · Assigned to: {selected.assignedGroup ?? "Everyone"}
            </p>
            <p className="mb-4 text-xs text-slate-500">{selected.description}</p>
            <label className="mb-1 block text-xs font-medium text-slate-600">Settings (JSON) — edit and save, then Sync an affected device in the Devices tab to see compliance recompute</label>
            <textarea
              value={editedSettings}
              onChange={(e) => setEditedSettings(e.target.value)}
              rows={10}
              className="mrta-scroll w-full rounded border border-slate-300 p-2 font-mono text-xs"
            />
            <button onClick={saveSettings} disabled={saving} className="mt-2 flex items-center gap-1.5 rounded bg-blue-700 px-3 py-1.5 text-xs font-medium text-white disabled:opacity-60">
              {saving ? <Loader2 size={12} className="animate-spin" /> : <Save size={12} />}
              Save policy
            </button>
          </div>
        )}
      </div>
      {showNew && (
        <NewPolicyModal
          onClose={() => setShowNew(false)}
          onCreated={() => {
            setShowNew(false);
            push("success", "Policy created.");
            load();
          }}
        />
      )}
    </div>
  );
}

function NewPolicyModal({ onClose, onCreated }: { onClose: () => void; onCreated: () => void }) {
  const [name, setName] = useState("");
  const [type, setType] = useState(POLICY_TYPES[0]);
  const [description, setDescription] = useState("");
  const [settings, setSettings] = useState("{}");
  const [assignedGroup, setAssignedGroup] = useState("All-Employees");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim()) {
      setError("Name is required");
      return;
    }
    setSaving(true);
    const res = await fetch("/api/configuration-policies", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, type, description, settings, assignedGroup }),
    });
    const data = await res.json();
    setSaving(false);
    if (!res.ok) {
      setError(data.error ?? "Failed to create policy");
      return;
    }
    onCreated();
  }

  return (
    <div className="absolute inset-0 z-50 flex items-center justify-center bg-black/30">
      <div className="w-[420px] rounded-lg bg-white p-5 shadow-2xl">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-slate-800">New Configuration Policy</h2>
          <button onClick={onClose} className="rounded p-1 hover:bg-slate-100">
            <X size={16} />
          </button>
        </div>
        <form onSubmit={handleSubmit} className="flex flex-col gap-3 text-xs">
          <div>
            <label className="mb-1 block font-medium text-slate-600">Name</label>
            <input value={name} onChange={(e) => setName(e.target.value)} className="w-full rounded border border-slate-300 px-2 py-1.5" />
          </div>
          <div>
            <label className="mb-1 block font-medium text-slate-600">Type</label>
            <select value={type} onChange={(e) => setType(e.target.value)} className="w-full rounded border border-slate-300 px-2 py-1.5">
              {POLICY_TYPES.map((t) => (
                <option key={t} value={t}>
                  {t.replaceAll("_", " ")}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="mb-1 block font-medium text-slate-600">Assigned group</label>
            <input value={assignedGroup} onChange={(e) => setAssignedGroup(e.target.value)} className="w-full rounded border border-slate-300 px-2 py-1.5" />
          </div>
          <div>
            <label className="mb-1 block font-medium text-slate-600">Description</label>
            <input value={description} onChange={(e) => setDescription(e.target.value)} className="w-full rounded border border-slate-300 px-2 py-1.5" />
          </div>
          <div>
            <label className="mb-1 block font-medium text-slate-600">Settings (JSON)</label>
            <textarea value={settings} onChange={(e) => setSettings(e.target.value)} rows={4} className="w-full rounded border border-slate-300 px-2 py-1.5 font-mono" />
          </div>
          {error && <p className="rounded bg-red-50 px-2 py-1.5 text-red-700">{error}</p>}
          <div className="mt-2 flex justify-end gap-2">
            <button type="button" onClick={onClose} className="rounded px-3 py-1.5 text-slate-600 hover:bg-slate-100">
              Cancel
            </button>
            <button type="submit" disabled={saving} className="flex items-center gap-1.5 rounded bg-blue-700 px-3 py-1.5 font-medium text-white hover:bg-blue-800 disabled:opacity-60">
              {saving && <Loader2 size={12} className="animate-spin" />}
              Create
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
