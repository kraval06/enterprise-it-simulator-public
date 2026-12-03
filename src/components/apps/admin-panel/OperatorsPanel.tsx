"use client";

import { useEffect, useMemo, useState } from "react";
import PasswordRequirements from "@/components/shared/PasswordRequirements";
import { checkPassword } from "@/lib/passwordPolicy";
import { Plus, X, Loader2, Trash2, KeyRound, UserX, UserCheck, LogOut } from "lucide-react";
import { useToastStore } from "@/store/toastStore";
import { useOperator } from "@/components/desktop/OperatorContext";
import { org } from "@/lib/org";

type Role = "ADMIN" | "TECHNICIAN";

interface OperatorRow {
  id: string;
  username: string;
  displayName: string;
  role: Role;
  createdAt: string;
  disabledAt: string | null;
  employee: { id: string; employeeNumber: string; jobTitle: string; adEnabled: boolean; computers: string[] } | null;
}

interface PermanentImpact {
  username: string;
  displayName: string;
  lastAdmin: boolean;
  unassignTickets: number;
  keptAssignedHistory: number;
  incidents: number;
  identity: null | { employeeNumber: string; archiveRequestedTickets: number; keptRequestedHistory: number; devices: string[]; assets: number; licenses: string[]; groups: number; entraRoles: number; appAssignments: number; directReports: number; tombstone: boolean };
  summary: string;
}

interface Impact {
  username: string;
  displayName: string;
  returnedTickets: number;
  pendingTickets: number;
  keptTickets: number;
  incidents: number;
  hasEmployee: boolean;
}

function Modal({ title, onClose, children, width = "w-96" }: { title: string; onClose: () => void; children: React.ReactNode; width?: string }) {
  return (
    <div className="absolute inset-0 z-50 flex items-center justify-center bg-black/30 p-4">
      <div className={`${width} max-h-full max-w-full overflow-y-auto rounded-lg bg-white p-5 shadow-2xl`} role="dialog" aria-label={title}>
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-slate-800">{title}</h2>
          <button onClick={onClose} className="rounded p-1 hover:bg-slate-100" aria-label="Close">
            <X size={16} />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

export default function OperatorsPanel() {
  const [operators, setOperators] = useState<OperatorRow[]>([]);
  const [jobTitles, setJobTitles] = useState<Record<Role, string[]>>({ ADMIN: [], TECHNICIAN: [] });
  const [showNew, setShowNew] = useState(false);
  const [deleting, setDeleting] = useState<{ row: OperatorRow; impact: Impact | null } | null>(null);
  const [resetting, setResetting] = useState<OperatorRow | null>(null);
  const [purging, setPurging] = useState<OperatorRow | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const push = useToastStore((s) => s.push);
  const self = useOperator();

  async function load() {
    const res = await fetch("/api/operators");
    const data = await res.json();
    if (res.ok) {
      setOperators(data.operators);
      setJobTitles(data.jobTitles);
    }
  }

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional fetch on mount
    load();
  }, []);

  async function changeRole(id: string, role: Role) {
    setBusy(id);
    const res = await fetch(`/api/operators/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ role }) });
    const data = await res.json();
    setBusy(null);
    if (!res.ok) return push("error", data.error ?? "Failed to change role");
    push("success", `${data.operator.username} is now ${role}.`);
    await load();
  }

  async function askDelete(row: OperatorRow) {
    setDeleting({ row, impact: null });
    const res = await fetch(`/api/operators/${row.id}/impact`);
    const data = await res.json();
    if (!res.ok) {
      setDeleting(null);
      return push("error", data.error ?? "Couldn't load the account");
    }
    setDeleting({ row, impact: data });
  }

  async function confirmDelete() {
    if (!deleting) return;
    const { row } = deleting;
    setBusy(row.id);
    const res = await fetch(`/api/operators/${row.id}`, { method: "DELETE" });
    const data = await res.json();
    setBusy(null);
    if (!res.ok) return push("error", data.error ?? "Failed to delete");
    setDeleting(null);
    push("success", `${row.username} deleted${data.returnedTickets ? `; ${data.returnedTickets} ticket(s) returned to the Unassigned queue` : ""}.`);
    // Service Desk listens for this and refreshes without a reload.
    window.dispatchEvent(new CustomEvent("mrta:tickets-changed"));
    await load();
  }

  async function setDisabled(row: OperatorRow, disable: boolean) {
    setBusy(row.id);
    const res = await fetch(`/api/operators/${row.id}/lifecycle`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: disable ? "disable" : "reactivate" }) });
    const data = await res.json();
    setBusy(null);
    if (!res.ok) return push("error", data.error ?? "Failed");
    push("success", disable ? `${row.username} disabled: sign-in blocked${data.sessionsEnded ? `, ${data.sessionsEnded} session(s) ended` : ""}${data.adDisabled ? ", AD account disabled" : ""}.` : `${row.username} reactivated${data.adEnabled ? "; AD account re-enabled" : ""}.`);
    await load();
  }

  // Only usable administrators count toward "the last administrator" (disabled ones can't sign in).
  const otherAdmins = (id: string) => operators.some((o) => o.role === "ADMIN" && o.id !== id && !o.disabledAt);

  return (
    <div className="p-4">
      <div className="mb-3 flex items-center justify-between gap-3">
        <p className="text-xs text-slate-500">Administrator and technician sign-in accounts. Each one is a real {org().shortName} employee with an AD account, Microsoft 365 license and a managed computer.</p>
        <button onClick={() => setShowNew(true)} className="flex shrink-0 items-center gap-1.5 rounded bg-blue-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-800">
          <Plus size={13} /> New Operator
        </button>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-xs">
          <thead className="bg-slate-100 text-left text-slate-600">
            <tr>
              <th className="px-3 py-2 font-medium">Username</th>
              <th className="px-3 py-2 font-medium">Name</th>
              <th className="px-3 py-2 font-medium">Employee</th>
              <th className="px-3 py-2 font-medium">Computer</th>
              <th className="px-3 py-2 font-medium">Role</th>
              <th className="px-3 py-2 font-medium"></th>
            </tr>
          </thead>
          <tbody>
            {operators.map((o) => (
              <tr key={o.id} className="border-b border-slate-100" data-testid={`operator-${o.username}`}>
                <td className="px-3 py-1.5 font-mono text-slate-700">
                  {o.username}
                  {o.disabledAt && <span className="ml-1.5 rounded bg-amber-100 px-1.5 py-0.5 font-sans text-[10px] font-medium text-amber-800" data-testid="operator-disabled">Disabled</span>}
                </td>
                <td className="px-3 py-1.5 text-slate-700">{o.displayName}</td>
                <td className="px-3 py-1.5 text-slate-600">
                  {o.employee ? (
                    <>
                      {o.employee.employeeNumber} · {o.employee.jobTitle}
                      {!o.employee.adEnabled && <span className="ml-1 text-amber-700">(AD disabled)</span>}
                    </>
                  ) : (
                    <span className="text-slate-400">Not linked</span>
                  )}
                </td>
                <td className="px-3 py-1.5 font-mono text-slate-600">{o.employee?.computers.join(", ") || "—"}</td>
                <td className="px-3 py-1.5">
                  <select
                    value={o.role}
                    disabled={busy === o.id || o.id === self.id}
                    onChange={(e) => changeRole(o.id, e.target.value as Role)}
                    className="rounded border border-slate-300 px-1.5 py-1 text-[11px]"
                    aria-label={`Role for ${o.username}`}
                  >
                    <option value="ADMIN" disabled={false}>ADMIN</option>
                    <option value="TECHNICIAN" disabled={o.role === "ADMIN" && !otherAdmins(o.id)}>TECHNICIAN</option>
                  </select>
                </td>
                <td className="whitespace-nowrap px-3 py-1.5 text-right">
                  {o.id !== self.id && (
                    <span className="inline-flex items-center gap-3">
                      <button onClick={() => setResetting(o)} disabled={busy === o.id} className="text-slate-600 hover:text-blue-700" title={`Reset password for ${o.username}`} aria-label={`Reset password for ${o.username}`}>
                        <KeyRound size={12} />
                      </button>
                      {o.disabledAt ? (
                        <button onClick={() => setDisabled(o, false)} disabled={busy === o.id} className="text-emerald-700 hover:text-emerald-800" title={`Reactivate ${o.username}`} aria-label={`Reactivate ${o.username}`}>
                          <UserCheck size={12} />
                        </button>
                      ) : (
                        <button onClick={() => setDisabled(o, true)} disabled={busy === o.id || (o.role === "ADMIN" && !otherAdmins(o.id))} className="text-amber-700 hover:text-amber-800 disabled:opacity-30" title={o.role === "ADMIN" && !otherAdmins(o.id) ? "The last administrator can't be disabled" : `Disable ${o.username} (blocks sign-in; keeps everything)`} aria-label={`Disable ${o.username}`}>
                          <UserX size={12} />
                        </button>
                      )}
                      <button
                        onClick={() => askDelete(o)}
                        disabled={busy === o.id || (o.role === "ADMIN" && !otherAdmins(o.id))}
                        className="text-red-600 hover:text-red-700 disabled:opacity-30"
                        title={o.role === "ADMIN" && !otherAdmins(o.id) ? "The last administrator can't be removed" : `Remove simulator login for ${o.username} (keeps the employee)`}
                        aria-label={`Remove simulator login for ${o.username}`}
                      >
                        <LogOut size={12} />
                      </button>
                      <button
                        onClick={() => setPurging(o)}
                        disabled={busy === o.id || (o.role === "ADMIN" && !otherAdmins(o.id))}
                        className="text-red-700 hover:text-red-800 disabled:opacity-30"
                        title={o.role === "ADMIN" && !otherAdmins(o.id) ? "The last administrator can't be deleted" : `Permanently delete ${o.username}`}
                        aria-label={`Permanently delete ${o.username}`}
                      >
                        <Trash2 size={12} />
                      </button>
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {showNew && (
        <NewOperatorModal
          jobTitles={jobTitles}
          onClose={() => setShowNew(false)}
          onCreated={(steps) => {
            setShowNew(false);
            push("success", `Operator account created. ${steps.length} provisioning step(s) completed.`);
            load();
          }}
        />
      )}

      {deleting && (
        <Modal title={`Remove simulator login for ${deleting.row.username}?`} onClose={() => setDeleting(null)}>
          {!deleting.impact ? (
            <p className="flex items-center gap-2 text-xs text-slate-500">
              <Loader2 size={12} className="animate-spin" /> Checking assigned tickets…
            </p>
          ) : (
            <div className="flex flex-col gap-2 text-xs text-slate-700" data-testid="delete-impact">
              <p>
                {deleting.impact.returnedTickets > 0
                  ? `Deleting this account will return ${deleting.impact.returnedTickets} assigned ticket${deleting.impact.returnedTickets === 1 ? "" : "s"} to the Unassigned queue.`
                  : "This account has no active assigned tickets."}{" "}
                Existing ticket history will be preserved.
              </p>
              {deleting.impact.pendingTickets > 0 && <p className="text-slate-500">{deleting.impact.pendingTickets} of them are pending and keep their pending status.</p>}
              {deleting.impact.keptTickets > 0 && <p className="text-slate-500">{deleting.impact.keptTickets} resolved or closed ticket(s) stay attributed to {deleting.impact.displayName}.</p>}
              {deleting.impact.incidents > 0 && <p className="text-slate-500">{deleting.impact.incidents} open major incident(s) will have no owner until someone takes ownership.</p>}
              <p className="text-slate-500">
                Only the sign-in is removed. {deleting.impact.hasEmployee ? "The employee's AD account, licenses and computer stay as they are; disable or offboard them separately if needed." : ""}
              </p>
              <div className="mt-2 flex justify-end gap-2">
                <button onClick={() => setDeleting(null)} className="rounded px-3 py-1.5 text-slate-600 hover:bg-slate-100">
                  Cancel
                </button>
                <button onClick={confirmDelete} disabled={busy === deleting.row.id} className="flex items-center gap-1.5 rounded bg-red-600 px-3 py-1.5 font-medium text-white hover:bg-red-700 disabled:opacity-60">
                  {busy === deleting.row.id && <Loader2 size={12} className="animate-spin" />}
                  Remove login
                </button>
              </div>
            </div>
          )}
        </Modal>
      )}

      {purging && (
        <PermanentDeleteModal
          row={purging}
          onClose={() => setPurging(null)}
          onDone={(msg) => {
            setPurging(null);
            push("success", msg);
            window.dispatchEvent(new CustomEvent("mrta:tickets-changed"));
            load();
          }}
        />
      )}

      {resetting && (
        <ResetPasswordModal
          row={resetting}
          onClose={() => setResetting(null)}
          onDone={(ended) => {
            push("success", `Password reset for ${resetting.username}.${ended ? ` ${ended} sign-in session(s) ended.` : ""}`);
            setResetting(null);
          }}
        />
      )}
    </div>
  );
}

/**
 * Permanent deletion: shows the server's impact summary for the chosen scope (login only,
 * or login + employee and directory identity), and requires the username to be typed.
 */
export function PermanentDeleteModal({ row, onClose, onDone }: { row: Pick<OperatorRow, "id" | "username" | "displayName">; onClose: () => void; onDone: (message: string) => void }) {
  const [deleteIdentity, setDeleteIdentity] = useState(true);
  const [impact, setImpact] = useState<PermanentImpact | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    fetch(`/api/operators/${row.id}/lifecycle?deleteIdentity=${deleteIdentity ? 1 : 0}`)
      .then(async (r) => ({ ok: r.ok, data: await r.json() }))
      .then(({ ok, data }) => {
        if (!live) return;
        if (ok) setImpact(data);
        else setError(data.error);
      });
    return () => {
      live = false;
    };
  }, [row.id, deleteIdentity]);

  async function submit() {
    setBusy(true);
    setError(null);
    const res = await fetch(`/api/operators/${row.id}/lifecycle`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "permanent-delete", deleteIdentity, confirmUsername: typed }) });
    const data = await res.json();
    setBusy(false);
    if (!res.ok) return setError(data.error ?? "Deletion failed");
    onDone(`${row.username} permanently deleted; ${data.returnedTickets} ticket(s) returned to the Unassigned queue${data.identity ? `; ${data.identity.licensesReleased} license(s) released, ${data.identity.assetsReturned} asset(s) returned` : ""}.`);
  }

  return (
    <Modal title={`Permanently delete ${row.username}?`} onClose={onClose} width="w-[30rem]">
      <div className="flex flex-col gap-2 text-xs text-slate-700" data-testid="permanent-delete">
        <label className="flex items-start gap-2 rounded border border-slate-200 p-2">
          <input type="checkbox" checked={deleteIdentity} onChange={(e) => { setImpact(null); setDeleteIdentity(e.target.checked); }} className="mt-0.5" data-testid="delete-identity" />
          <span>
            <span className="font-medium">Also delete {row.displayName}&apos;s employee and directory identity</span>
            <span className="block text-slate-500">AD and Entra account, groups, licenses and mailbox are removed; computers return to storage. Unchecked: only the sign-in is removed.</span>
          </span>
        </label>
        {!impact && !error && (
          <p className="flex items-center gap-2 text-slate-500"><Loader2 size={12} className="animate-spin" /> Checking what this affects…</p>
        )}
        {impact && (
          <>
            <p className="rounded bg-red-50 p-2 text-red-800" data-testid="delete-summary">{impact.summary}</p>
            <ul className="list-disc space-y-0.5 pl-4 text-slate-600">
              <li>{impact.unassignTickets} active assigned ticket(s) return to the Unassigned queue; {impact.keptAssignedHistory} resolved/closed keep their technician.</li>
              {impact.incidents > 0 && <li>{impact.incidents} open major incident(s) lose their owner.</li>}
              {impact.identity && (
                <>
                  <li>Licenses released: {impact.identity.licenses.join(", ") || "none"}.</li>
                  <li>Computers returned to storage: {impact.identity.devices.join(", ") || "none"} ({impact.identity.assets} asset record(s)).</li>
                  <li>{impact.identity.groups} group membership(s), {impact.identity.entraRoles} Entra role(s), {impact.identity.appAssignments} app assignment(s) removed.</li>
                  {impact.identity.archiveRequestedTickets > 0 && <li>{impact.identity.archiveRequestedTickets} open ticket(s) they requested are archived with a reason (not deleted).</li>}
                  {impact.identity.directReports > 0 && <li>{impact.identity.directReports} direct report(s) move to the next manager up.</li>}
                  <li>{impact.identity.tombstone ? "Their name stays on historical tickets, work orders and sign-in logs; they disappear from every directory." : "Nothing historical refers to them, so the employee record is deleted."}</li>
                </>
              )}
              <li>Audit history is always kept.</li>
            </ul>
            {impact.lastAdmin && <p className="rounded bg-amber-50 p-2 text-amber-800">This is the last usable administrator and can&apos;t be deleted.</p>}
          </>
        )}
        <label className="mt-1">
          Type <span className="font-mono font-semibold">{row.username}</span> to confirm
          <input value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" data-testid="confirm-username" className="mt-0.5 w-full rounded border border-slate-300 px-2 py-1.5 font-mono" />
        </label>
        {error && <p className="rounded bg-red-50 p-2 text-red-700">{error}</p>}
        <div className="mt-1 flex justify-end gap-2">
          <button onClick={onClose} className="rounded px-3 py-1.5 text-slate-600 hover:bg-slate-100">Cancel</button>
          <button onClick={submit} disabled={busy || !impact || impact.lastAdmin || typed !== row.username} data-testid="confirm-permanent-delete" className="flex items-center gap-1.5 rounded bg-red-700 px-3 py-1.5 font-medium text-white hover:bg-red-800 disabled:opacity-50">
            {busy && <Loader2 size={12} className="animate-spin" />} Permanently delete
          </button>
        </div>
      </div>
    </Modal>
  );
}

function ResetPasswordModal({ row, onClose, onDone }: { row: OperatorRow; onClose: () => void; onDone: (sessionsEnded: number) => void }) {
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const valid = checkPassword(password).ok && password === confirm;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!valid) return;
    setSaving(true);
    const res = await fetch(`/api/operators/${row.id}/password`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password }) });
    const data = await res.json();
    setSaving(false);
    if (!res.ok) return setError(data.error ?? "Failed to reset the password");
    onDone(data.sessionsEnded ?? 0);
  }

  return (
    <Modal title={`Reset password: ${row.username}`} onClose={onClose}>
      <form onSubmit={submit} className="flex flex-col gap-3 text-xs">
        <p className="text-slate-500">Sets a new sign-in password for {row.displayName}. Every session they have open ends, so they sign in again with the new password. The change is recorded on their AD account and in the audit log (without the password).</p>
        <div>
          <label className="mb-1 block font-medium text-slate-600" htmlFor="reset-pw">New password</label>
          <input id="reset-pw" type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} className="w-full rounded border border-slate-300 px-2 py-1.5" />
          <PasswordRequirements password={password} className="mt-1.5" />
        </div>
        <div>
          <label className="mb-1 block font-medium text-slate-600" htmlFor="reset-pw2">Confirm password</label>
          <input id="reset-pw2" type="password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} className="w-full rounded border border-slate-300 px-2 py-1.5" />
          {confirm && password !== confirm && <p className="mt-1 text-red-700">The passwords don&apos;t match.</p>}
        </div>
        {error && <p className="rounded bg-red-50 px-2 py-1.5 text-red-700">{error}</p>}
        <div className="mt-2 flex justify-end gap-2">
          <button type="button" onClick={onClose} className="rounded px-3 py-1.5 text-slate-600 hover:bg-slate-100">
            Cancel
          </button>
          <button type="submit" disabled={saving || !valid} className="flex items-center gap-1.5 rounded bg-blue-700 px-3 py-1.5 font-medium text-white hover:bg-blue-800 disabled:opacity-60">
            {saving && <Loader2 size={12} className="animate-spin" />}
            Reset password
          </button>
        </div>
      </form>
    </Modal>
  );
}

interface LinkableEmployee {
  id: string;
  displayName: string;
  username: string;
  employeeNumber: string;
  jobTitle: string;
  department: { name: string } | null;
}

function NewOperatorModal({ jobTitles, onClose, onCreated }: { jobTitles: Record<Role, string[]>; onClose: () => void; onCreated: (steps: string[]) => void }) {
  const [mode, setMode] = useState<"new" | "link">("new");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [role, setRole] = useState<Role>("TECHNICIAN");
  const [jobTitle, setJobTitle] = useState("");
  const [employees, setEmployees] = useState<LinkableEmployee[] | null>(null);
  const [query, setQuery] = useState("");
  const [linkId, setLinkId] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const titles = jobTitles[role] ?? [];
  const title = titles.includes(jobTitle) ? jobTitle : titles[0] ?? "";

  useEffect(() => {
    if (mode !== "link" || employees) return;
    let alive = true;
    fetch("/api/operators/linkable-employees").then((r) => r.json()).then((d) => alive && setEmployees(d.employees ?? [])).catch(() => alive && setEmployees([]));
    return () => {
      alive = false;
    };
  }, [mode, employees]);

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (employees ?? []).filter((e) => !q || `${e.displayName} ${e.username} ${e.employeeNumber} ${e.jobTitle}`.toLowerCase().includes(q)).slice(0, 50);
  }, [employees, query]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!username || !password || (mode === "new" ? !firstName.trim() || !lastName.trim() : !linkId)) {
      setError(mode === "new" ? "Username, password, first and last name are required." : "Choose the employee to link, then a username and password.");
      return;
    }
    setSaving(true);
    setError(null);
    const res = await fetch("/api/operators", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password, role, ...(mode === "new" ? { firstName, lastName, jobTitle: title } : { linkEmployeeId: linkId }) }),
    });
    const data = await res.json();
    setSaving(false);
    if (!res.ok) return setError(data.error ?? "Failed to create operator");
    onCreated(data.operator.steps ?? []);
  }

  return (
    <Modal title="New Operator Account" onClose={onClose} width="w-[28rem]">
      <form onSubmit={handleSubmit} className="flex flex-col gap-3 text-xs">
        <div className="flex gap-1 rounded bg-slate-100 p-0.5" role="tablist">
          {(["new", "link"] as const).map((m) => (
            <button key={m} type="button" role="tab" aria-selected={mode === m} onClick={() => setMode(m)} className={`flex-1 rounded px-2 py-1 ${mode === m ? "bg-white font-medium text-slate-800 shadow-sm" : "text-slate-600"}`}>
              {m === "new" ? "New employee" : "Existing employee"}
            </button>
          ))}
        </div>
        <div>
          <label className="mb-1 block font-medium text-slate-600" htmlFor="op-role">Role</label>
          <select id="op-role" value={role} onChange={(e) => setRole(e.target.value as Role)} className="w-full rounded border border-slate-300 px-2 py-1.5">
            <option value="TECHNICIAN">Technician (limited)</option>
            <option value="ADMIN">Administrator (full access)</option>
          </select>
        </div>
        {mode === "new" ? (
          <>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="mb-1 block font-medium text-slate-600" htmlFor="op-first">First name</label>
                <input id="op-first" value={firstName} onChange={(e) => setFirstName(e.target.value)} className="w-full rounded border border-slate-300 px-2 py-1.5" />
              </div>
              <div>
                <label className="mb-1 block font-medium text-slate-600" htmlFor="op-last">Last name</label>
                <input id="op-last" value={lastName} onChange={(e) => setLastName(e.target.value)} className="w-full rounded border border-slate-300 px-2 py-1.5" />
              </div>
            </div>
            <div>
              <label className="mb-1 block font-medium text-slate-600" htmlFor="op-title">Job title</label>
              <select id="op-title" value={title} onChange={(e) => setJobTitle(e.target.value)} className="w-full rounded border border-slate-300 px-2 py-1.5">
                {titles.map((t) => (
                  <option key={t}>{t}</option>
                ))}
              </select>
            </div>
          </>
        ) : (
          <div>
            <label className="mb-1 block font-medium text-slate-600" htmlFor="op-find">Employee</label>
            <input id="op-find" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search name, username or employee ID" className="mb-1 w-full rounded border border-slate-300 px-2 py-1.5" />
            <div className="max-h-40 overflow-y-auto rounded border border-slate-200">
              {employees === null ? (
                <p className="p-2 text-slate-400">Loading…</p>
              ) : matches.length === 0 ? (
                <p className="p-2 text-slate-400">No matching employees without a staff login.</p>
              ) : (
                matches.map((e) => (
                  <button
                    key={e.id}
                    type="button"
                    onClick={() => {
                      setLinkId(e.id);
                      if (!username) setUsername(e.username);
                    }}
                    className={`block w-full px-2 py-1 text-left ${linkId === e.id ? "bg-blue-50 text-blue-800" : "hover:bg-slate-50"}`}
                  >
                    {e.displayName} <span className="font-mono text-slate-500">{e.username}</span> <span className="text-slate-400">· {e.employeeNumber} · {e.jobTitle}{e.department ? `, ${e.department.name}` : ""}</span>
                  </button>
                ))
              )}
            </div>
          </div>
        )}
        <div>
          <label className="mb-1 block font-medium text-slate-600" htmlFor="op-user">Username</label>
          <input id="op-user" value={username} onChange={(e) => setUsername(e.target.value.toLowerCase())} className="w-full rounded border border-slate-300 px-2 py-1.5 font-mono" />
          {mode === "new" && <p className="mt-1 text-slate-400">Also the AD username and the start of the email address (@{org().emailDomain}).</p>}
        </div>
        <div>
          <label className="mb-1 block font-medium text-slate-600" htmlFor="op-pw">Password</label>
          <input id="op-pw" type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} className="w-full rounded border border-slate-300 px-2 py-1.5" />
          <PasswordRequirements password={password} className="mt-1.5" />
        </div>
        <p className="text-slate-500">Creating the account also {mode === "new" ? "creates the employee and their AD account in the IT OU" : "links the employee's existing record"}, adds the role&apos;s groups, syncs to Entra ID, assigns a Microsoft 365 license and an enrolled laptop. If any step fails, nothing is created.</p>
        {error && <p className="rounded bg-red-50 px-2 py-1.5 text-red-700">{error}</p>}
        <div className="mt-1 flex justify-end gap-2">
          <button type="button" onClick={onClose} className="rounded px-3 py-1.5 text-slate-600 hover:bg-slate-100">
            Cancel
          </button>
          <button type="submit" disabled={saving || !checkPassword(password).ok} className="flex items-center gap-1.5 rounded bg-blue-700 px-3 py-1.5 font-medium text-white hover:bg-blue-800 disabled:opacity-60">
            {saving && <Loader2 size={12} className="animate-spin" />}
            Create
          </button>
        </div>
      </form>
    </Modal>
  );
}
