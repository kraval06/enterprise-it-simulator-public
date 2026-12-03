"use client";

import { confirmRisk } from "@/store/riskStore";
import { useEffect, useState } from "react";
import { Search, Plus, X, Loader2, UserMinus } from "lucide-react";
import type { GroupListItem, GroupDetail as GroupDetailType } from "./types";
import EmployeePicker from "@/components/apps/asset-management/EmployeePicker";
import { useToastStore } from "@/store/toastStore";

export default function GroupsPanel() {
  const [groups, setGroups] = useState<GroupListItem[]>([]);
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [showNew, setShowNew] = useState(false);
  const push = useToastStore((s) => s.push);

  async function load() {
    const res = await fetch("/api/groups");
    const data = await res.json();
    if (res.ok) setGroups(data.groups);
  }

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional fetch on mount
    load();
  }, []);

  const filtered = groups.filter((g) => g.name.toLowerCase().includes(query.toLowerCase()));

  if (selectedId) {
    return <GroupDetail groupId={selectedId} onBack={() => setSelectedId(null)} onChanged={load} />;
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-2 border-b border-slate-200 bg-slate-50 px-4 py-2.5">
        <div className="flex h-8 flex-1 items-center gap-2 rounded border border-slate-300 bg-white px-2">
          <Search size={13} className="text-slate-400" />
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search groups" className="w-full text-xs outline-none" />
        </div>
        <button onClick={() => setShowNew(true)} className="flex items-center gap-1.5 rounded bg-blue-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-800">
          <Plus size={13} /> New Group
        </button>
      </div>
      <div className="mrta-scroll flex-1 overflow-auto">
        <table className="w-full border-collapse text-xs">
          <thead className="sticky top-0 bg-slate-100 text-left text-slate-600">
            <tr>
              <th className="px-3 py-2 font-medium">Name</th>
              <th className="px-3 py-2 font-medium">Type</th>
              <th className="px-3 py-2 font-medium">Description</th>
              <th className="px-3 py-2 font-medium">Members</th>
            </tr>
          </thead>
          <tbody>
            {filtered.map((g) => (
              <tr key={g.id} onClick={() => setSelectedId(g.id)} className="cursor-pointer border-b border-slate-100 hover:bg-blue-50">
                <td className="px-3 py-1.5 font-medium text-slate-800">{g.name}</td>
                <td className="px-3 py-1.5 text-slate-500">{g.type}</td>
                <td className="px-3 py-1.5 text-slate-500">{g.description ?? "—"}</td>
                <td className="px-3 py-1.5 text-slate-600">{g._count.members}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {showNew && (
        <NewGroupModal
          onClose={() => setShowNew(false)}
          onCreated={() => {
            setShowNew(false);
            push("success", "Security group created.");
            load();
          }}
        />
      )}
    </div>
  );
}

function GroupDetail({ groupId, onBack, onChanged }: { groupId: string; onBack: () => void; onChanged: () => void }) {
  const [group, setGroup] = useState<GroupDetailType | null>(null);
  const [adding, setAdding] = useState(false);
  const push = useToastStore((s) => s.push);

  async function load() {
    const res = await fetch(`/api/groups/${groupId}`);
    const data = await res.json();
    if (res.ok) setGroup(data.group);
  }

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional fetch on mount
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groupId]);

  async function addMember(employeeId: string) {
    if (!(await confirmRisk("ADD_GROUP_MEMBER", "Add this person to the group? They get its access immediately.", [employeeId, groupId]))) return;
    const res = await fetch(`/api/groups/${groupId}/members`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ employeeId }),
    });
    const data = await res.json();
    if (!res.ok) {
      push("error", data.error ?? "Failed to add member");
      return;
    }
    push("success", "Member added.");
    setAdding(false);
    await load();
    onChanged();
  }

  async function removeMember(employeeId: string, name: string) {
    if (!(await confirmRisk("REMOVE_GROUP_MEMBER", `Remove ${name} from this group?`, [employeeId, groupId]))) return;
    const res = await fetch(`/api/groups/${groupId}/members`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ employeeId }),
    });
    if (!res.ok) {
      const data = await res.json();
      push("error", data.error ?? "Failed to remove member");
      return;
    }
    push("success", `Removed ${name} from group.`);
    await load();
    onChanged();
  }

  if (!group) {
    return (
      <div className="flex h-full items-center justify-center text-slate-400">
        <Loader2 className="animate-spin" size={20} />
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-3 border-b border-slate-200 bg-slate-50 px-4 py-2.5">
        <button onClick={onBack} className="rounded p-1 text-xs hover:bg-slate-200">
          ← Back
        </button>
        <div>
          <p className="text-sm font-semibold text-slate-800">{group.name}</p>
          <p className="text-[11px] text-slate-500">
            {group.type} · {group.description ?? "No description"}
          </p>
        </div>
        <button onClick={() => setAdding((a) => !a)} className="ml-auto flex items-center gap-1.5 rounded bg-blue-700 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-blue-800">
          <Plus size={12} /> Add Member
        </button>
      </div>

      {adding && (
        <div className="border-b border-slate-200 bg-blue-50 p-3">
          <EmployeePicker onSelect={(id) => addMember(id)} placeholder="Search for an employee to add…" />
        </div>
      )}

      <div className="mrta-scroll flex-1 overflow-auto p-4 text-sm">
        <NestedGroups group={group} onChanged={async () => { await load(); onChanged(); }} />
        <p className="mb-1 text-xs font-medium text-slate-500">Members ({group.members.length})</p>
        <table className="w-full border-collapse text-xs">
          <tbody>
            {group.members.map((m) => (
              <tr key={m.employee.id} className="border-b border-slate-100">
                <td className="px-2 py-1.5 font-medium text-slate-800">{m.employee.displayName}</td>
                <td className="px-2 py-1.5 text-slate-500">{m.employee.jobTitle}</td>
                <td className="px-2 py-1.5 text-slate-500">{m.employee.department?.name ?? "—"}</td>
                <td className="px-2 py-1.5 text-right">
                  <button
                    onClick={() => removeMember(m.employee.id, m.employee.displayName)}
                    className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-red-600 hover:bg-red-50"
                  >
                    <UserMinus size={11} /> Remove
                  </button>
                </td>
              </tr>
            ))}
            {group.members.length === 0 && (
              <tr>
                <td className="px-2 py-3 text-slate-400">No members yet.</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function NewGroupModal({ onClose, onCreated }: { onClose: () => void; onCreated: () => void }) {
  const [name, setName] = useState("");
  const [type, setType] = useState<"SECURITY" | "DISTRIBUTION">("SECURITY");
  const [description, setDescription] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim()) {
      setError("Name is required");
      return;
    }
    setSaving(true);
    const res = await fetch("/api/groups", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, type, description }),
    });
    const data = await res.json();
    setSaving(false);
    if (!res.ok) {
      setError(data.error ?? "Failed to create group");
      return;
    }
    onCreated();
  }

  return (
    <div className="absolute inset-0 z-50 flex items-center justify-center bg-black/30">
      <div className="w-96 rounded-lg bg-white p-5 shadow-2xl">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-slate-800">New Security Group</h2>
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
            <select value={type} onChange={(e) => setType(e.target.value as "SECURITY" | "DISTRIBUTION")} className="w-full rounded border border-slate-300 px-2 py-1.5">
              <option value="SECURITY">Security</option>
              <option value="DISTRIBUTION">Distribution</option>
            </select>
          </div>
          <div>
            <label className="mb-1 block font-medium text-slate-600">Description</label>
            <input value={description} onChange={(e) => setDescription(e.target.value)} className="w-full rounded border border-slate-300 px-2 py-1.5" />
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

/**
 * Group nesting: the groups this group contains (their members get everything this group
 * grants) and the groups it is inside. Changes are audited like membership changes.
 */
function NestedGroups({ group, onChanged }: { group: { id: string; name: string; type: string; parentOfNested: { childGroup: { id: string; name: string } }[]; childOfNested: { parentGroup: { id: string; name: string } }[] }; onChanged: () => Promise<void> }) {
  const push = useToastStore((s) => s.push);
  const [all, setAll] = useState<{ id: string; name: string; type: string }[]>([]);
  const [child, setChild] = useState("");
  useEffect(() => {
    fetch("/api/groups")
      .then((r) => r.json())
      .then((d) => setAll(d.groups ?? []));
  }, []);
  async function change(childGroupId: string, action: "add" | "remove", label: string) {
    if (!(await confirmRisk(action === "add" ? "ADD_GROUP_MEMBER" : "REMOVE_GROUP_MEMBER", action === "add" ? `Nest ${label} inside ${group.name}? Its members get everything ${group.name} grants.` : `Remove ${label} from ${group.name}? Its members lose what ${group.name} grants them.`, [childGroupId, group.id]))) return;
    const r = await fetch(`/api/groups/${group.id}/nested`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ childGroupId, action }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) return push("error", d.error ?? "Couldn't change nesting");
    push("success", action === "add" ? `${label} is now a member of ${group.name}.` : `${label} removed from ${group.name}.`);
    setChild("");
    await onChanged();
  }
  const contained = new Set(group.parentOfNested.map((n) => n.childGroup.id));
  const options = all.filter((g) => g.id !== group.id && g.type === "SECURITY" && !contained.has(g.id));
  return (
    <div className="mb-4" data-testid="nested-groups">
      <p className="mb-1 text-xs font-medium text-slate-500">Member groups (nested)</p>
      {group.parentOfNested.map((n) => (
        <p key={n.childGroup.id} className="flex items-center gap-2 text-xs text-slate-600">
          Contains group <span className="font-medium">{n.childGroup.name}</span>
          <button onClick={() => change(n.childGroup.id, "remove", n.childGroup.name)} className="text-red-600 hover:underline">
            Remove
          </button>
        </p>
      ))}
      {group.parentOfNested.length === 0 && <p className="text-xs text-slate-400">No groups are nested in this one.</p>}
      {group.type === "SECURITY" && (
        <div className="mt-1 flex items-center gap-2">
          <select value={child} onChange={(e) => setChild(e.target.value)} className="rounded border border-slate-300 px-1.5 py-1 text-xs" aria-label="Group to nest">
            <option value="">Add a group as a member…</option>
            {options.map((g) => (
              <option key={g.id} value={g.id}>{g.name}</option>
            ))}
          </select>
          <button disabled={!child} onClick={() => change(child, "add", all.find((g) => g.id === child)?.name ?? "the group")} className="rounded bg-blue-700 px-2 py-1 text-xs text-white disabled:opacity-40">
            Add group
          </button>
        </div>
      )}
      {group.childOfNested.length > 0 && (
        <p className="mt-2 text-xs text-slate-600">
          Member of: {group.childOfNested.map((n) => n.parentGroup.name).join(", ")}
        </p>
      )}
    </div>
  );
}
