"use client";

import { useState } from "react";
import { X, Loader2 } from "lucide-react";
import EmployeePicker from "@/components/apps/asset-management/EmployeePicker";
import { useToastStore } from "@/store/toastStore";

const CATEGORIES = [
  "Account Management",
  "Networking",
  "Hardware",
  "Printers",
  "Microsoft 365",
  "Software",
  "Active Directory",
  "Intune",
  "Identity",
  "Security",
  "File Services",
  "Windows",
  "Onboarding",
];

export default function NewTicketModal({ onClose, onCreated }: { onClose: () => void; onCreated: () => void }) {
  const [type, setType] = useState<"INC" | "REQ">("INC");
  const [shortDescription, setShortDescription] = useState("");
  const [description, setDescription] = useState("");
  const [category, setCategory] = useState(CATEGORIES[0]);
  const [priority, setPriority] = useState<"P1" | "P2" | "P3" | "P4">("P3");
  const [requester, setRequester] = useState<{ id: string; name: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const push = useToastStore((s) => s.push);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (!shortDescription || !description || !requester) {
      setError("Short description, description, and requesting employee are all required.");
      return;
    }
    setSaving(true);
    const res = await fetch("/api/tickets", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type,
        shortDescription,
        description,
        category,
        priority,
        impact: "Medium",
        urgency: "Medium",
        requestingEmployeeId: requester.id,
        slaHours: priority === "P1" ? 4 : priority === "P2" ? 8 : priority === "P3" ? 24 : 72,
      }),
    });
    const data = await res.json();
    setSaving(false);
    if (!res.ok) {
      setError(data.error ?? "Failed to create ticket");
      push("error", data.error ?? "Failed to create ticket");
      return;
    }
    push("success", `Ticket ${data.ticket.number} created.`);
    onCreated();
  }

  return (
    <div className="absolute inset-0 z-50 flex items-center justify-center bg-black/30">
      <div className="w-[480px] rounded-lg bg-white p-5 shadow-2xl">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-slate-800">New Ticket</h2>
          <button onClick={onClose} className="rounded p-1 hover:bg-slate-100">
            <X size={16} />
          </button>
        </div>
        <form onSubmit={handleSubmit} className="flex flex-col gap-3 text-xs">
          <div className="grid grid-cols-3 gap-3">
            <div>
              <label className="mb-1 block font-medium text-slate-600">Type</label>
              <select value={type} onChange={(e) => setType(e.target.value as "INC" | "REQ")} className="w-full rounded border border-slate-300 px-2 py-1.5">
                <option value="INC">Incident</option>
                <option value="REQ">Request</option>
              </select>
            </div>
            <div>
              <label className="mb-1 block font-medium text-slate-600">Category</label>
              <select value={category} onChange={(e) => setCategory(e.target.value)} className="w-full rounded border border-slate-300 px-2 py-1.5">
                {CATEGORIES.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="mb-1 block font-medium text-slate-600">Priority</label>
              <select value={priority} onChange={(e) => setPriority(e.target.value as "P1" | "P2" | "P3" | "P4")} className="w-full rounded border border-slate-300 px-2 py-1.5">
                <option value="P1">P1 — Critical</option>
                <option value="P2">P2 — High</option>
                <option value="P3">P3 — Medium</option>
                <option value="P4">P4 — Low</option>
              </select>
            </div>
          </div>
          <div>
            <label className="mb-1 block font-medium text-slate-600">Short description</label>
            <input
              value={shortDescription}
              onChange={(e) => setShortDescription(e.target.value)}
              className="w-full rounded border border-slate-300 px-2 py-1.5 outline-none focus:border-blue-600"
            />
          </div>
          <div>
            <label className="mb-1 block font-medium text-slate-600">Description</label>
            <textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              rows={3}
              className="w-full rounded border border-slate-300 px-2 py-1.5 outline-none focus:border-blue-600"
            />
          </div>
          <div>
            <label className="mb-1 block font-medium text-slate-600">Requesting employee</label>
            <EmployeePicker onSelect={(id, name) => setRequester({ id, name })} placeholder="Search for the employee reporting this…" />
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
              Create ticket
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
