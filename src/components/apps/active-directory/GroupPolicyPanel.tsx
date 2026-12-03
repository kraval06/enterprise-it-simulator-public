"use client";

import { confirmRisk } from "@/store/riskStore";
import { useEffect, useState } from "react";
import { Plus, X, Loader2, Link2, Unlink } from "lucide-react";
import type { GpoListItem } from "./types";
import GpoDriveMapsEditor from "./GpoDriveMapsEditor";
import { useToastStore } from "@/store/toastStore";

export default function GroupPolicyPanel() {
  const [gpos, setGpos] = useState<GpoListItem[]>([]);
  const [ous, setOus] = useState<{ id: string; path: string }[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [showNew, setShowNew] = useState(false);
  const [linkOuId, setLinkOuId] = useState("");
  const push = useToastStore((s) => s.push);

  async function load() {
    const [gpoRes, ouRes] = await Promise.all([fetch("/api/gpos"), fetch("/api/ous")]);
    const gpoData = await gpoRes.json();
    const ouData = await ouRes.json();
    if (gpoRes.ok) setGpos(gpoData.gpos);
    if (ouRes.ok) setOus(ouData.ous);
  }

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional fetch on mount
    load();
  }, []);

  const selected = gpos.find((g) => g.id === selectedId) ?? null;

  async function link() {
    if (!selected || !linkOuId) return;
    if (!(await confirmRisk("LINK_GPO", `Link ${selected.name} to this organizational unit? It applies to everyone in it.`, [selected.id, linkOuId]))) return;
    const res = await fetch(`/api/gpos/${selected.id}/links`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ouId: linkOuId }),
    });
    const data = await res.json();
    if (!res.ok) {
      push("error", data.error ?? "Failed to link");
      return;
    }
    push("success", "GPO linked to organizational unit.");
    setLinkOuId("");
    await load();
  }

  async function unlink(ouId: string) {
    if (!selected) return;
    if (!(await confirmRisk("UNLINK_GPO", `Unlink ${selected.name}? Everyone in the organizational unit loses its settings.`, [selected.id, ouId]))) return;
    const res = await fetch(`/api/gpos/${selected.id}/links`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ouId }),
    });
    if (!res.ok) {
      const data = await res.json();
      push("error", data.error ?? "Failed to unlink");
      return;
    }
    push("success", "GPO unlinked from organizational unit.");
    await load();
  }

  return (
    <div className="flex h-full">
      <div className="mrta-scroll w-72 shrink-0 overflow-auto border-r border-slate-200 bg-slate-50">
        <div className="flex items-center justify-between border-b border-slate-200 p-2">
          <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Group Policy Objects</p>
          <button onClick={() => setShowNew(true)} className="rounded p-1 hover:bg-slate-200">
            <Plus size={13} />
          </button>
        </div>
        {gpos.map((g) => (
          <button
            key={g.id}
            onClick={() => setSelectedId(g.id)}
            className={`block w-full border-b border-slate-100 px-3 py-2 text-left text-xs ${
              selectedId === g.id ? "bg-blue-100" : "hover:bg-slate-100"
            }`}
          >
            <p className="font-medium text-slate-800">{g.name}</p>
            <p className="text-slate-500">{g.links.length} OU link(s)</p>
          </button>
        ))}
      </div>
      <div className="mrta-scroll flex-1 overflow-auto p-4">
        {!selected ? (
          <div className="flex h-full items-center justify-center text-sm text-slate-400">Select a GPO to view details</div>
        ) : (
          <div className="text-sm">
            <h2 className="mb-1 font-semibold text-slate-800">{selected.name}</h2>
            <p className="mb-4 text-xs text-slate-500">{selected.description ?? "No description"}</p>

            <p className="mb-1 text-xs font-medium text-slate-500">Linked organizational units</p>
            <div className="mb-4 space-y-1">
              {selected.links.map((l) => (
                <div key={l.ou.id} className="flex items-center justify-between rounded border border-slate-100 px-2 py-1 text-xs">
                  <span>{l.ou.path}</span>
                  <button onClick={() => unlink(l.ou.id)} className="flex items-center gap-1 text-red-600 hover:underline">
                    <Unlink size={11} /> Unlink
                  </button>
                </div>
              ))}
              {selected.links.length === 0 && <p className="text-xs text-slate-400">Not linked to any OU.</p>}
            </div>

            <div className="mb-4 flex items-center gap-2">
              <select value={linkOuId} onChange={(e) => setLinkOuId(e.target.value)} className="flex-1 rounded border border-slate-300 px-2 py-1.5 text-xs">
                <option value="">Select an OU to link…</option>
                {ous.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.path}
                  </option>
                ))}
              </select>
              <button onClick={link} disabled={!linkOuId} className="flex items-center gap-1.5 rounded bg-blue-700 px-2.5 py-1.5 text-xs font-medium text-white disabled:opacity-50">
                <Link2 size={12} /> Link
              </button>
            </div>

            <GpoDriveMapsEditor key={selected.id} gpoId={selected.id} onSaved={load} />
            <p className="mb-1 text-xs font-medium text-slate-500">Settings</p>
            <pre className="mrta-scroll max-h-64 overflow-auto rounded border border-slate-200 bg-slate-50 p-3 text-[11px] text-slate-700">
              {JSON.stringify(JSON.parse(selected.settingsJson), null, 2)}
            </pre>
          </div>
        )}
      </div>
      {showNew && (
        <NewGpoModal
          onClose={() => setShowNew(false)}
          onCreated={() => {
            setShowNew(false);
            push("success", "GPO created.");
            load();
          }}
        />
      )}
    </div>
  );
}

function NewGpoModal({ onClose, onCreated }: { onClose: () => void; onCreated: () => void }) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [settings, setSettings] = useState("{}");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim()) {
      setError("Name is required");
      return;
    }
    setSaving(true);
    const res = await fetch("/api/gpos", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, description, settings }),
    });
    const data = await res.json();
    setSaving(false);
    if (!res.ok) {
      setError(data.error ?? "Failed to create GPO");
      return;
    }
    onCreated();
  }

  return (
    <div className="absolute inset-0 z-50 flex items-center justify-center bg-black/30">
      <div className="w-[420px] rounded-lg bg-white p-5 shadow-2xl">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-slate-800">New Group Policy Object</h2>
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
            <label className="mb-1 block font-medium text-slate-600">Description</label>
            <input value={description} onChange={(e) => setDescription(e.target.value)} className="w-full rounded border border-slate-300 px-2 py-1.5" />
          </div>
          <div>
            <label className="mb-1 block font-medium text-slate-600">Settings (JSON)</label>
            <textarea
              value={settings}
              onChange={(e) => setSettings(e.target.value)}
              rows={4}
              className="w-full rounded border border-slate-300 px-2 py-1.5 font-mono"
            />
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
