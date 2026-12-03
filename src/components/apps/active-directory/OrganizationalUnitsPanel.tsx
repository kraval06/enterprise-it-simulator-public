"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Folder, FolderOpen, Monitor, User, RefreshCw, Loader2, Search, X, ArrowUp, ArrowDown, ArrowUpDown } from "lucide-react";
import type { OUNode, DeviceListItem } from "./types";
import EmployeeDetail from "@/components/apps/employee-directory/EmployeeDetail";
import type { EmployeeListItem } from "@/components/apps/employee-directory/types";
import { useToastStore } from "@/store/toastStore";
import { sortUsers, nextSort, userStatusLabel, DEFAULT_USER_SORT, type UserSortKey, type SortDirection } from "./userSort";
import { org } from "@/lib/org";

const USER_COLUMNS: { key: UserSortKey; label: string }[] = [
  { key: "displayName", label: "Name" },
  { key: "username", label: "Username" },
  { key: "jobTitle", label: "Job title" },
  { key: "department", label: "Department" },
  { key: "ou", label: "OU" },
  { key: "status", label: "Status" },
];

function buildTree(flat: OUNode[]): OUNode[] {
  const byId = new Map(flat.map((n) => [n.id, { ...n, children: [] as OUNode[] }]));
  const roots: OUNode[] = [];
  for (const node of byId.values()) {
    if (node.parentId && byId.has(node.parentId)) {
      byId.get(node.parentId)!.children!.push(node);
    } else {
      roots.push(node);
    }
  }
  return roots;
}

export default function OrganizationalUnitsPanel() {
  const [tree, setTree] = useState<OUNode[]>([]);
  const [selectedOu, setSelectedOu] = useState<OUNode | null>(null);
  const [employees, setEmployees] = useState<EmployeeListItem[]>([]);
  const [devices, setDevices] = useState<DeviceListItem[]>([]);
  const [selectedEmployeeId, setSelectedEmployeeId] = useState<string | null>(null);
  const [gpUpdateBusy, setGpUpdateBusy] = useState(false);
  const push = useToastStore((s) => s.push);

  // Search spans the whole directory by default (like ADUC's "Find Users"), or just
  // the selected OU. Sorting persists across OU navigation and search.
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<"directory" | "ou">("directory");
  const [searchResults, setSearchResults] = useState<EmployeeListItem[]>([]);
  const [searching, setSearching] = useState(false);
  const [sort, setSort] = useState<{ key: UserSortKey; direction: SortDirection }>(DEFAULT_USER_SORT);
  const [searchRefresh, setSearchRefresh] = useState(0);
  const searchSeq = useRef(0);
  const searchActive = query.trim().length > 0;
  const searchOuId = scope === "ou" ? selectedOu?.id : undefined;

  useEffect(() => {
    if (!searchActive) return;
    const seq = ++searchSeq.current;
    const t = setTimeout(async () => {
      setSearching(true);
      const params = new URLSearchParams({ q: query.trim() });
      if (searchOuId) params.set("organizationalUnitId", searchOuId);
      const res = await fetch(`/api/employees?${params.toString()}`);
      const data = await res.json();
      // Ignore responses that arrive after a newer keystroke's request was sent.
      if (seq !== searchSeq.current) return;
      if (res.ok) setSearchResults(data.employees);
      setSearching(false);
    }, 200);
    return () => clearTimeout(t);
  }, [query, searchActive, searchOuId, searchRefresh]);

  const sortedUsers = useMemo(
    () => sortUsers(searchActive ? searchResults : employees, sort.key, sort.direction),
    [searchActive, searchResults, employees, sort]
  );

  function clearSearch() {
    searchSeq.current++;
    setQuery("");
    setSearchResults([]);
    setSearching(false);
  }

  async function loadOus() {
    const res = await fetch("/api/ous");
    const data = await res.json();
    if (res.ok) setTree(buildTree(data.ous));
  }

  async function loadScoped(ouId: string) {
    const [empRes, devRes] = await Promise.all([
      fetch(`/api/employees?organizationalUnitId=${ouId}`),
      fetch(`/api/devices?organizationalUnitId=${ouId}`),
    ]);
    const empData = await empRes.json();
    const devData = await devRes.json();
    if (empRes.ok) setEmployees(empData.employees);
    if (devRes.ok) setDevices(devData.devices);
  }

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional fetch on mount
    loadOus();
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional fetch when selection changes
    if (selectedOu) loadScoped(selectedOu.id);
  }, [selectedOu]);

  async function runGpUpdate() {
    if (!selectedOu) return;
    setGpUpdateBusy(true);
    const res = await fetch(`/api/ous/${selectedOu.id}/gpupdate`, { method: "POST" });
    const data = await res.json();
    setGpUpdateBusy(false);
    if (!res.ok) {
      push("error", data.error ?? "gpupdate failed");
      return;
    }
    const names = data.report.appliedGpos.map((g: { name: string }) => g.name);
    push(
      "info",
      names.length
        ? `gpupdate /force: ${names.length} GPO(s) applied to ${data.report.ouPath}: ${names.join(", ")}`
        : `gpupdate /force: no GPOs linked to ${data.report.ouPath}`
    );
  }

  if (selectedEmployeeId) {
    return (
      <EmployeeDetail
        employeeId={selectedEmployeeId}
        onBack={() => setSelectedEmployeeId(null)}
        onChanged={() => {
          if (selectedOu) loadScoped(selectedOu.id);
          // Re-run the active search so status changes (e.g. an unlock) show on return.
          if (searchActive) setSearchRefresh((n) => n + 1);
        }}
      />
    );
  }

  const usersTable = (
    <table className="mb-4 w-full border-collapse text-xs">
      <thead className="text-left text-[11px] text-slate-500">
        <tr className="border-b border-slate-200">
          {USER_COLUMNS.map((c) => {
            const active = sort.key === c.key;
            const SortIcon = !active ? ArrowUpDown : sort.direction === "asc" ? ArrowUp : ArrowDown;
            return (
              <th key={c.key} className="px-2 py-1 font-medium" aria-sort={active ? (sort.direction === "asc" ? "ascending" : "descending") : "none"}>
                <button
                  onClick={() => setSort((cur) => nextSort(cur, c.key))}
                  className={`flex items-center gap-1 rounded px-0.5 hover:text-slate-800 ${active ? "text-blue-700" : ""}`}
                  title={`Sort by ${c.label.toLowerCase()}`}
                >
                  {c.label}
                  <SortIcon size={10} className={active ? "" : "opacity-40"} />
                </button>
              </th>
            );
          })}
        </tr>
      </thead>
      <tbody>
        {sortedUsers.map((e) => (
          <tr key={e.id} onClick={() => setSelectedEmployeeId(e.id)} className="cursor-pointer border-b border-slate-100 hover:bg-blue-50">
            <td className="px-2 py-1.5 font-medium text-slate-800">{e.displayName}</td>
            <td className="px-2 py-1.5 font-mono text-slate-500">{e.username}</td>
            <td className="px-2 py-1.5 text-slate-500">{e.jobTitle}</td>
            <td className="px-2 py-1.5 text-slate-500">{e.department?.name ?? "—"}</td>
            <td className="px-2 py-1.5 text-slate-500">{e.organizationalUnit?.name ?? "—"}</td>
            <td className="px-2 py-1.5">
              <span className={e.adLockedOut ? "text-red-600" : e.adEnabled ? "text-emerald-600" : "text-slate-400"}>{userStatusLabel(e)}</span>
            </td>
          </tr>
        ))}
        {sortedUsers.length === 0 && !searching && (
          <tr>
            <td colSpan={USER_COLUMNS.length} className="px-2 py-6 text-center text-slate-400">
              {searchActive
                ? `No users match “${query.trim()}”${scope === "ou" && selectedOu ? ` in ${selectedOu.name}` : ""}. Try a first or last name, username, email, employee ID, or OU.`
                : "No users in this OU."}
            </td>
          </tr>
        )}
      </tbody>
    </table>
  );

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b border-slate-200 bg-white px-3 py-2">
        <div className="flex h-8 min-w-[220px] flex-1 items-center gap-2 rounded border border-slate-300 px-2 focus-within:border-blue-600">
          <Search size={13} className="shrink-0 text-slate-400" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => e.key === "Escape" && query && (e.stopPropagation(), clearSearch())}
            placeholder="Search users by name, username, email, employee ID, or OU"
            aria-label="Search Active Directory users"
            className="w-full text-xs outline-none"
          />
          {searching && <Loader2 size={12} className="shrink-0 animate-spin text-slate-400" />}
          {query && (
            <button onClick={clearSearch} className="shrink-0 rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700" aria-label="Clear search">
              <X size={13} />
            </button>
          )}
        </div>
        <select
          value={scope}
          onChange={(e) => setScope(e.target.value as "directory" | "ou")}
          className="h-8 rounded border border-slate-300 px-2 text-xs"
          aria-label="Search scope"
        >
          <option value="directory">Entire directory</option>
          <option value="ou" disabled={!selectedOu}>
            {selectedOu ? `This OU (${selectedOu.name})` : "This OU (select one)"}
          </option>
        </select>
      </div>
      <div className="flex min-h-0 flex-1">
      <div className="mrta-scroll w-56 shrink-0 overflow-auto border-r border-slate-200 bg-slate-50 p-2 text-xs">
        <p className="mb-1 px-1 text-[10px] font-semibold uppercase tracking-wide text-slate-400">{org().adDomain}</p>
        {tree.map((node) => (
          <OuRow key={node.id} node={node} depth={0} selectedId={selectedOu?.id} onSelect={setSelectedOu} />
        ))}
      </div>
      <div className="flex-1 overflow-hidden">
        {searchActive ? (
          <div className="flex h-full flex-col">
            <div className="border-b border-slate-200 bg-slate-50 px-4 py-2">
              <p className="text-sm font-semibold text-slate-800">Search results</p>
              <p className="text-[11px] text-slate-500">
                {searching ? "Searching…" : `${sortedUsers.length} user${sortedUsers.length === 1 ? "" : "s"}`} matching “{query.trim()}” in{" "}
                {scope === "ou" && selectedOu ? selectedOu.path : `${org().adDomain} (entire directory)`}
              </p>
            </div>
            <div className="mrta-scroll flex-1 overflow-auto p-3">{usersTable}</div>
          </div>
        ) : !selectedOu ? (
          <div className="flex h-full items-center justify-center text-sm text-slate-400">Select an organizational unit, or search for a user above</div>
        ) : (
          <div className="flex h-full flex-col">
            <div className="flex items-center justify-between border-b border-slate-200 bg-slate-50 px-4 py-2">
              <div>
                <p className="text-sm font-semibold text-slate-800">{selectedOu.name}</p>
                <p className="text-[11px] text-slate-500">{selectedOu.path}</p>
              </div>
              <button
                onClick={runGpUpdate}
                disabled={gpUpdateBusy}
                className="flex items-center gap-1.5 rounded bg-slate-700 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-60"
              >
                {gpUpdateBusy ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
                gpupdate /force
              </button>
            </div>
            <div className="mrta-scroll flex-1 overflow-auto p-3">
              <SectionHeader icon={User} label={`Users (${employees.length})`} />
              {usersTable}

              <SectionHeader icon={Monitor} label={`Computers (${devices.length})`} />
              <table className="w-full border-collapse text-xs">
                <tbody>
                  {devices.map((d) => (
                    <tr key={d.id} className="border-b border-slate-100">
                      <td className="px-2 py-1.5 font-mono text-slate-700">{d.hostname}</td>
                      <td className="px-2 py-1.5 text-slate-500">{d.deviceType.replaceAll("_", " ")}</td>
                      <td className="px-2 py-1.5 text-slate-500">{d.assignedEmployee?.displayName ?? "Unassigned"}</td>
                      <td className="px-2 py-1.5">
                        <span className={d.onlineStatus === "ONLINE" ? "text-emerald-600" : "text-slate-400"}>{d.onlineStatus}</span>
                      </td>
                    </tr>
                  ))}
                  {devices.length === 0 && (
                    <tr>
                      <td className="px-2 py-3 text-slate-400">No computers in this OU.</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>
      </div>
    </div>
  );
}

function SectionHeader({ icon: Icon, label }: { icon: typeof User; label: string }) {
  return (
    <div className="mb-1 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
      <Icon size={12} /> {label}
    </div>
  );
}

function OuRow({
  node,
  depth,
  selectedId,
  onSelect,
}: {
  node: OUNode;
  depth: number;
  selectedId?: string;
  onSelect: (node: OUNode) => void;
}) {
  const [open, setOpen] = useState(true);
  const hasChildren = (node.children?.length ?? 0) > 0;
  const Icon = selectedId === node.id ? FolderOpen : Folder;
  const sortedChildren = useMemo(() => [...(node.children ?? [])].sort((a, b) => a.name.localeCompare(b.name)), [node.children]);

  return (
    <div>
      <button
        onClick={() => {
          onSelect(node);
          if (hasChildren) setOpen((o) => !o);
        }}
        style={{ paddingLeft: depth * 14 }}
        className={`flex w-full items-center gap-1.5 rounded px-1.5 py-1 text-left ${
          selectedId === node.id ? "bg-blue-100 text-blue-800" : "hover:bg-slate-100 text-slate-700"
        }`}
      >
        <Icon size={13} className="shrink-0" />
        <span className="truncate">{node.name}</span>
      </button>
      {hasChildren && open && (
        <div>
          {sortedChildren.map((child) => (
            <OuRow key={child.id} node={child} depth={depth + 1} selectedId={selectedId} onSelect={onSelect} />
          ))}
        </div>
      )}
    </div>
  );
}
