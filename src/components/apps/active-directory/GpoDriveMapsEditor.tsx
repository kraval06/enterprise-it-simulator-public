"use client";

import { useEffect, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { useToastStore } from "@/store/toastStore";

/**
 * Group Policy Preferences › Drive Maps for one GPO: letter, path, and optional targeting to
 * a security group (nested membership counts). Users get the change at their next sign-in
 * or gpupdate /force — saving here doesn't touch anyone's drives directly.
 */
interface Item { letter: string; path: string; group: string | null }

export default function GpoDriveMapsEditor({ gpoId, onSaved }: { gpoId: string; onSaved: () => void }) {
  const push = useToastStore((s) => s.push);
  const [items, setItems] = useState<Item[] | null>(null);
  const [dirty, setDirty] = useState(false);
  const [groups, setGroups] = useState<string[]>([]);
  useEffect(() => {
    let live = true;
    Promise.all([fetch(`/api/gpos/${gpoId}/drives`).then((r) => r.json()), fetch("/api/file-servers").then((r) => r.json())]).then(([d, fs]) => {
      if (!live) return;
      setItems((d.drives ?? []).map((i: Item) => ({ letter: i.letter, path: i.path, group: i.group ?? null })));
      setGroups((fs.groups ?? []).map((g: { name: string }) => g.name));
      setDirty(false);
    });
    return () => {
      live = false;
    };
  }, [gpoId]);
  if (!items) return null;
  const set = (i: number, patch: Partial<Item>) => {
    setItems(items.map((x, j) => (j === i ? { ...x, ...patch } : x)));
    setDirty(true);
  };
  async function save() {
    const r = await fetch(`/api/gpos/${gpoId}/drives`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ drives: items }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) return push("error", d.error ?? "Couldn't save drive maps");
    setItems(d.drives);
    setDirty(false);
    push("success", "Drive maps saved. Users get them at their next sign-in or gpupdate /force.");
    onSaved();
  }
  return (
    <div className="mb-4" data-testid="gpo-drive-maps">
      <p className="mb-1 text-xs font-medium text-slate-500">Drive maps (User Configuration › Preferences)</p>
      <table className="w-full text-xs">
        <thead className="text-left text-slate-500">
          <tr>
            <th className="py-1 font-medium">Letter</th>
            <th className="py-1 font-medium">Location</th>
            <th className="py-1 font-medium">Item-level targeting (security group)</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {items.map((it, i) => (
            <tr key={i}>
              <td className="py-0.5 pr-1">
                <input value={it.letter} onChange={(e) => set(i, { letter: e.target.value.toUpperCase() })} className="w-12 rounded border border-slate-300 px-1 py-0.5" aria-label="Drive letter" />
              </td>
              <td className="py-0.5 pr-1">
                <input value={it.path} onChange={(e) => set(i, { path: e.target.value })} className="w-full rounded border border-slate-300 px-1 py-0.5 font-mono" aria-label="UNC path" />
              </td>
              <td className="py-0.5 pr-1">
                <select value={it.group ?? ""} onChange={(e) => set(i, { group: e.target.value || null })} className="w-full rounded border border-slate-300 px-1 py-0.5" aria-label="Target group">
                  <option value="">Everyone the GPO applies to</option>
                  {it.group && !groups.includes(it.group) && <option value={it.group}>{it.group} (not found)</option>}
                  {groups.map((g) => (
                    <option key={g} value={g}>{g}</option>
                  ))}
                </select>
              </td>
              <td>
                <button onClick={() => { setItems(items.filter((_, j) => j !== i)); setDirty(true); }} className="rounded p-1 text-red-600 hover:bg-red-50" aria-label="Remove drive map">
                  <Trash2 size={12} />
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="mt-1 flex gap-2">
        <button onClick={() => { setItems([...items, { letter: "", path: "\\\\", group: null }]); setDirty(true); }} className="flex items-center gap-1 rounded border border-slate-300 px-2 py-0.5 text-xs hover:bg-slate-100">
          <Plus size={12} /> Add drive map
        </button>
        <button onClick={save} disabled={!dirty} className="rounded bg-blue-700 px-3 py-0.5 text-xs font-medium text-white disabled:opacity-40">
          Save drive maps
        </button>
      </div>
    </div>
  );
}
