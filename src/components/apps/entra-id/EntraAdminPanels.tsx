"use client";

import { confirmRisk } from "@/store/riskStore";
import { useCallback, useEffect, useState } from "react";
import { CheckCircle2, XCircle, Trash2, Search } from "lucide-react";
import { useToastStore } from "@/store/toastStore";
import { useOperator } from "@/components/desktop/OperatorContext";

interface PersonOption {
  id: string;
  displayName: string;
  username: string;
}

/** Search-as-you-type employee picker shared by the role and app assignment forms. */
function PersonPicker({ value, onChange, label }: { value: PersonOption | null; onChange: (p: PersonOption | null) => void; label: string }) {
  const [q, setQ] = useState("");
  const [results, setResults] = useState<PersonOption[]>([]);
  useEffect(() => {
    if (!q.trim()) return;
    const t = setTimeout(async () => {
      const res = await fetch(`/api/employees?q=${encodeURIComponent(q.trim())}`);
      if (res.ok) setResults((await res.json()).employees.slice(0, 8));
    }, 200);
    return () => clearTimeout(t);
  }, [q]);
  if (value)
    return (
      <span className="flex h-8 items-center gap-2 rounded border border-slate-300 bg-slate-50 px-2 text-xs">
        {value.displayName} ({value.username})
        <button onClick={() => onChange(null)} className="text-slate-400 hover:text-slate-700" aria-label="Clear user">
          ×
        </button>
      </span>
    );
  return (
    <div className="relative">
      <div className="flex h-8 w-60 items-center gap-1.5 rounded border border-slate-300 px-2">
        <Search size={12} className="text-slate-400" />
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search users" aria-label={label} className="w-full text-xs outline-none" />
      </div>
      {q.trim() && results.length > 0 && (
        <ul className="absolute z-20 mt-1 w-72 rounded border border-slate-200 bg-white py-1 shadow-lg">
          {results.map((r) => (
            <li key={r.id}>
              <button
                onClick={() => {
                  onChange(r);
                  setQ("");
                  setResults([]);
                }}
                className="block w-full px-3 py-1.5 text-left text-xs hover:bg-blue-50"
              >
                {r.displayName} <span className="text-slate-400">{r.username}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

async function call(url: string, method: string, body?: unknown) {
  const res = await fetch(url, { method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, data };
}

// ── Roles and administrators ──────────────────────────────────────────────────

interface RoleRow {
  name: string;
  privileged: boolean;
  description: string;
  assignments: { id: string; assignedAt: string; assignedBy: string; employee: { id: string; displayName: string; username: string; entraMfaRegistered: boolean } }[];
}

export function RolesPanel() {
  const operator = useOperator();
  const push = useToastStore((s) => s.push);
  const [roles, setRoles] = useState<RoleRow[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  const [person, setPerson] = useState<PersonOption | null>(null);
  const load = useCallback(async () => {
    const { ok, data } = await call("/api/entra/roles", "GET");
    if (ok) setRoles(data.roles);
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load on mount
    load();
  }, [load]);
  const isAdmin = operator.role === "ADMIN";

  return (
    <div className="space-y-2" data-testid="roles-panel">
      {!isAdmin && <p className="rounded bg-amber-50 p-2 text-xs text-amber-800">You can view role holders. Assigning and removing roles requires a simulator administrator account.</p>}
      {roles.map((r) => (
        <section key={r.name} className="rounded border border-slate-200 bg-white">
          <button onClick={() => setOpen(open === r.name ? null : r.name)} className="flex w-full items-center justify-between px-3 py-2 text-left">
            <span>
              <span className="text-sm font-medium">{r.name}</span>
              {r.privileged && <span className="ml-2 rounded bg-red-50 px-1.5 text-[10px] font-medium text-red-700">PRIVILEGED</span>}
              <span className="block text-xs text-slate-500">{r.description}</span>
            </span>
            <span className="text-xs text-slate-500">{r.assignments.length} assignment(s)</span>
          </button>
          {open === r.name && (
            <div className="border-t border-slate-100 px-3 py-2">
              <ul className="mb-2 space-y-1 text-xs">
                {r.assignments.length === 0 && <li className="text-slate-400">No one holds this role.</li>}
                {r.assignments.map((a) => (
                  <li key={a.id} className="flex items-center justify-between">
                    <span>
                      {a.employee.displayName} <span className="text-slate-400">({a.employee.username}) · assigned {new Date(a.assignedAt).toLocaleDateString()} by {a.assignedBy}</span>
                    </span>
                    {isAdmin && (
                      <button
                        aria-label={`Remove ${r.name} from ${a.employee.username}`}
                        onClick={async () => {
                          if (!(await confirmRisk("ENTRA_ROLE_REMOVE", `Remove ${r.name} from ${a.employee.displayName}?`, [a.employee.id]))) return;
                          const { ok, data } = await call(`/api/entra/roles/${a.id}`, "DELETE");
                          push(ok ? "success" : "error", ok ? `${r.name} removed from ${a.employee.displayName}.` : data.error);
                          load();
                        }}
                        className="rounded p-1 text-slate-400 hover:bg-red-50 hover:text-red-600"
                      >
                        <Trash2 size={13} />
                      </button>
                    )}
                  </li>
                ))}
              </ul>
              {isAdmin && (
                <div className="flex flex-wrap items-center gap-2">
                  <PersonPicker value={person} onChange={setPerson} label={`User to assign ${r.name}`} />
                  <button
                    disabled={!person}
                    onClick={async () => {
                      if (!(await confirmRisk("ENTRA_ROLE_ASSIGN", `Give ${person!.displayName} this directory role?`, [person!.id]))) return;
                      const { ok, data } = await call("/api/entra/roles", "POST", { employeeId: person!.id, roleName: r.name });
                      push(ok ? "success" : "error", ok ? `${r.name} assigned to ${person!.displayName}.` : data.error);
                      if (ok) setPerson(null);
                      load();
                    }}
                    className="rounded bg-blue-700 px-3 py-1.5 text-xs text-white disabled:opacity-50"
                  >
                    Add assignment
                  </button>
                </div>
              )}
            </div>
          )}
        </section>
      ))}
    </div>
  );
}

// ── Enterprise applications (+ What If) ───────────────────────────────────────

interface AppRow {
  id: string;
  name: string;
  publisher: string;
  ssoMode: string;
  assignmentRequired: boolean;
  requireCompliantDevice: boolean;
  enabled: boolean;
  assignments: { id: string; employee: { displayName: string; username: string } | null; group: { name: string } | null }[];
}

export function EnterpriseAppsPanel() {
  const push = useToastStore((s) => s.push);
  const [apps, setApps] = useState<AppRow[]>([]);
  const [groups, setGroups] = useState<{ id: string; name: string }[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  const [person, setPerson] = useState<PersonOption | null>(null);
  const [groupId, setGroupId] = useState("");
  const load = useCallback(async () => {
    const { ok, data } = await call("/api/entra/apps", "GET");
    if (ok) setApps(data.apps);
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load on mount
    load();
    call("/api/groups", "GET").then(({ ok, data }) => ok && setGroups(data.groups));
  }, [load]);
  const patch = async (app: AppRow, body: Record<string, boolean>, msg: string) => {
    const { ok, data } = await call(`/api/entra/apps/${app.id}`, "PATCH", body);
    push(ok ? "success" : "error", ok ? msg : data.error);
    load();
  };

  return (
    <div className="space-y-4" data-testid="apps-panel">
      <div className="space-y-2">
        {apps.map((a) => (
          <section key={a.id} className="rounded border border-slate-200 bg-white">
            <button onClick={() => setOpen(open === a.id ? null : a.id)} className="flex w-full items-center justify-between px-3 py-2 text-left">
              <span>
                <span className="text-sm font-medium">{a.name}</span>
                <span className="block text-xs text-slate-500">
                  {a.publisher} · {a.ssoMode} SSO · {a.assignmentRequired ? "assignment required" : "all users"}
                  {a.requireCompliantDevice ? " · compliant device required" : ""}
                  {a.enabled ? "" : " · DISABLED"}
                </span>
              </span>
              <span className="text-xs text-slate-500">{a.assignments.length} assignment(s)</span>
            </button>
            {open === a.id && (
              <div className="space-y-2 border-t border-slate-100 px-3 py-2 text-xs">
                <div className="flex flex-wrap gap-4">
                  <label className="flex items-center gap-1.5">
                    <input type="checkbox" checked={a.enabled} onChange={(e) => patch(a, { enabled: e.target.checked }, `${a.name} ${e.target.checked ? "enabled" : "disabled"} for sign-in.`)} /> Enabled for users to sign in
                  </label>
                  <label className="flex items-center gap-1.5">
                    <input type="checkbox" checked={a.assignmentRequired} onChange={(e) => patch(a, { assignmentRequired: e.target.checked }, `${a.name}: assignment ${e.target.checked ? "required" : "not required"}.`)} /> Assignment required
                  </label>
                  <label className="flex items-center gap-1.5">
                    <input type="checkbox" checked={a.requireCompliantDevice} onChange={(e) => patch(a, { requireCompliantDevice: e.target.checked }, `${a.name}: compliant device ${e.target.checked ? "required" : "not required"}.`)} /> Require compliant device (Conditional Access)
                  </label>
                </div>
                <ul className="space-y-1">
                  {a.assignments.map((x) => (
                    <li key={x.id} className="flex items-center justify-between">
                      <span>{x.employee ? `${x.employee.displayName} (${x.employee.username})` : `Group: ${x.group?.name}`}</span>
                      <button
                        aria-label="Remove assignment"
                        onClick={async () => {
                          const { ok, data } = await call(`/api/entra/app-assignments/${x.id}`, "DELETE");
                          push(ok ? "success" : "error", ok ? "Assignment removed." : data.error);
                          load();
                        }}
                        className="rounded p-1 text-slate-400 hover:bg-red-50 hover:text-red-600"
                      >
                        <Trash2 size={13} />
                      </button>
                    </li>
                  ))}
                </ul>
                <div className="flex flex-wrap items-center gap-2">
                  <PersonPicker value={person} onChange={setPerson} label={`User to assign to ${a.name}`} />
                  <span className="text-slate-400">or</span>
                  <select value={groupId} onChange={(e) => setGroupId(e.target.value)} aria-label="Group to assign" className="h-8 rounded border border-slate-300 px-2">
                    <option value="">Choose a group…</option>
                    {groups.map((g) => (
                      <option key={g.id} value={g.id}>
                        {g.name}
                      </option>
                    ))}
                  </select>
                  <button
                    disabled={!person && !groupId}
                    onClick={async () => {
                      const { ok, data } = await call(`/api/entra/apps/${a.id}/assignments`, "POST", person ? { employeeId: person.id } : { groupId });
                      push(ok ? "success" : "error", ok ? `Assigned to ${a.name}.` : data.error);
                      if (ok) {
                        setPerson(null);
                        setGroupId("");
                      }
                      load();
                    }}
                    className="rounded bg-blue-700 px-3 py-1.5 text-white disabled:opacity-50"
                  >
                    Add assignment
                  </button>
                </div>
              </div>
            )}
          </section>
        ))}
      </div>
      <WhatIf apps={apps} />
    </div>
  );
}

function WhatIf({ apps }: { apps: AppRow[] }) {
  const [person, setPerson] = useState<PersonOption | null>(null);
  const [appId, setAppId] = useState("");
  const [devices, setDevices] = useState<{ id: string; hostname: string }[]>([]);
  const [deviceId, setDeviceId] = useState("");
  const [result, setResult] = useState<{ result: string; checks: { name: string; ok: boolean; detail: string }[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!person) return;
    fetch("/api/devices")
      .then((r) => r.json())
      .then((d) => setDevices((d.devices ?? []).filter((x: { assignedEmployee: { id: string } | null }) => x.assignedEmployee?.id === person.id)));
  }, [person]);
  return (
    <section className="rounded border border-slate-200 bg-white p-3" data-testid="what-if">
      <h3 className="text-sm font-medium">What If — test a sign-in</h3>
      <p className="mb-2 text-xs text-slate-500">Evaluates the account, Conditional Access, app assignment and device against current state. Nothing is logged.</p>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <PersonPicker
          value={person}
          onChange={(p) => {
            setPerson(p);
            setDeviceId("");
            setDevices([]);
          }}
          label="What If user"
        />
        <select value={appId} onChange={(e) => setAppId(e.target.value)} aria-label="What If application" className="h-8 rounded border border-slate-300 px-2">
          <option value="">Application…</option>
          {apps.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
            </option>
          ))}
        </select>
        <select value={deviceId} onChange={(e) => setDeviceId(e.target.value)} aria-label="What If device" className="h-8 rounded border border-slate-300 px-2">
          <option value="">No device / unknown</option>
          {devices.map((d) => (
            <option key={d.id} value={d.id}>
              {d.hostname}
            </option>
          ))}
        </select>
        <button
          disabled={!person || !appId}
          onClick={async () => {
            setError(null);
            const { ok, data } = await call("/api/entra/what-if", "POST", { employeeId: person!.id, appId, deviceId: deviceId || null });
            if (ok) setResult(data.evaluation);
            else setError(data.error);
          }}
          className="rounded bg-blue-700 px-3 py-1.5 text-white disabled:opacity-50"
        >
          What If
        </button>
      </div>
      {error && <p className="mt-2 text-xs text-red-600">{error}</p>}
      {result && (
        <div className="mt-3 text-xs" data-testid="what-if-result">
          <p className={`mb-1 font-semibold ${result.result === "Success" ? "text-emerald-700" : "text-red-700"}`}>Result: {result.result}</p>
          <ul className="space-y-0.5">
            {result.checks.map((c) => (
              <li key={c.name} className="flex gap-1.5">
                {c.ok ? <CheckCircle2 size={12} className="mt-0.5 text-emerald-600" /> : <XCircle size={12} className="mt-0.5 text-red-600" />}
                <span>
                  <b className="font-medium">{c.name}:</b> {c.detail}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

// ── Devices ────────────────────────────────────────────────────────────────────

interface DeviceRow {
  id: string;
  hostname: string;
  deviceType: string;
  operatingSystem: string;
  complianceStatus: string;
  intuneEnrolled: boolean;
  domainJoined: boolean;
  entraDeviceEnabled: boolean;
  assignedEmployee: { displayName: string } | null;
}

export function EntraDevicesPanel() {
  const push = useToastStore((s) => s.push);
  const [q, setQ] = useState("");
  const [devices, setDevices] = useState<DeviceRow[]>([]);
  const [onlyDisabled, setOnlyDisabled] = useState(false);
  const load = useCallback(async () => {
    const res = await fetch(`/api/devices${q.trim() ? `?q=${encodeURIComponent(q.trim())}` : ""}`);
    if (res.ok) setDevices((await res.json()).devices);
  }, [q]);
  useEffect(() => {
    const t = setTimeout(load, 200);
    return () => clearTimeout(t);
  }, [load]);
  const rows = devices.filter((d) => !onlyDisabled || !d.entraDeviceEnabled);
  return (
    <div data-testid="entra-devices">
      <div className="mb-2 flex flex-wrap items-center gap-3 text-xs">
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search devices or users" aria-label="Search Entra devices" className="h-8 w-64 rounded border border-slate-300 px-2" />
        <label className="flex items-center gap-1.5">
          <input type="checkbox" checked={onlyDisabled} onChange={(e) => setOnlyDisabled(e.target.checked)} /> Disabled only
        </label>
        <span className="text-slate-500">{rows.length} device(s)</span>
      </div>
      <table className="w-full text-xs">
        <thead className="text-left text-slate-500">
          <tr className="border-b border-slate-200">
            <th className="py-1.5 font-medium">Name</th>
            <th className="font-medium">Join type</th>
            <th className="font-medium">Owner</th>
            <th className="font-medium">MDM</th>
            <th className="font-medium">Compliant</th>
            <th className="font-medium">State</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.map((d) => (
            <tr key={d.id} className="border-b border-slate-50" data-device={d.hostname}>
              <td className="py-1.5 font-mono">{d.hostname}</td>
              <td>{d.deviceType.startsWith("WINDOWS") ? (d.domainJoined ? "Microsoft Entra hybrid joined" : "Microsoft Entra registered") : "Microsoft Entra registered"}</td>
              <td>{d.assignedEmployee?.displayName ?? "—"}</td>
              <td>{d.intuneEnrolled ? "Microsoft Intune" : "None"}</td>
              <td className={d.complianceStatus === "COMPLIANT" ? "text-emerald-700" : "text-red-700"}>{d.complianceStatus === "COMPLIANT" ? "Yes" : "No"}</td>
              <td className={d.entraDeviceEnabled ? "" : "font-medium text-red-700"}>{d.entraDeviceEnabled ? "Enabled" : "Disabled"}</td>
              <td className="text-right">
                <button
                  onClick={async () => {
                    const { ok, data } = await call(`/api/entra/devices/${d.id}`, "PATCH", { enabled: !d.entraDeviceEnabled });
                    push(ok ? "success" : "error", ok ? `${d.hostname} ${d.entraDeviceEnabled ? "disabled" : "enabled"} in Entra ID.` : data.error);
                    load();
                  }}
                  className="rounded border border-slate-300 px-2 py-0.5 hover:bg-slate-50"
                >
                  {d.entraDeviceEnabled ? "Disable" : "Enable"}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
