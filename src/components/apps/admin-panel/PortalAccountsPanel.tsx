"use client";

import { useEffect, useState } from "react";
import PasswordRequirements from "@/components/shared/PasswordRequirements";
import { checkPassword } from "@/lib/passwordPolicy";
import { KeyRound, LogOut, Plus, Trash2, UserCheck, UserX } from "lucide-react";
import { useToastStore } from "@/store/toastStore";
import { PermanentDeleteModal } from "@/components/apps/admin-panel/OperatorsPanel";
import { org } from "@/lib/org";

interface Account {
  id: string;
  username: string;
  displayName: string;
  disabledAt: string | null;
  mustChangePassword: boolean;
  createdAt: string;
  employee: { id: string; displayName: string; jobTitle: string; adEnabled: boolean; adLockedOut: boolean } | null;
}
interface EmployeeHit {
  id: string;
  displayName: string;
  username: string;
  jobTitle: string;
}

/**
 * Self-service portal logins for fictional employees. The admin sets a temporary
 * password (typed here, sent once to the server, never stored in the browser); the
 * employee must change it at first sign-in.
 */
export default function PortalAccountsPanel() {
  const push = useToastStore((s) => s.push);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<EmployeeHit[]>([]);
  const [chosen, setChosen] = useState<EmployeeHit | null>(null);
  const [password, setPassword] = useState("");
  const [resetFor, setResetFor] = useState<Account | null>(null);
  const [purging, setPurging] = useState<Account | null>(null);

  async function setDisabled(a: Account, disable: boolean) {
    const res = await fetch(`/api/operators/${a.id}/lifecycle`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: disable ? "disable" : "reactivate" }) });
    const data = await res.json();
    if (!res.ok) return push("error", data.error ?? "Failed");
    push("success", `${a.username} ${disable ? "disabled" : "reactivated"}.`);
    load();
  }

  async function load() {
    const res = await fetch("/api/admin/portal-accounts").catch(() => null);
    if (res?.ok) setAccounts((await res.json()).accounts);
  }
  useEffect(() => {
    load();
  }, []);
  useEffect(() => {
    if (q.trim().length < 2) return;
    const t = setTimeout(async () => {
      const res = await fetch(`/api/employees?q=${encodeURIComponent(q.trim())}&status=ACTIVE`).catch(() => null);
      if (res?.ok) setHits(((await res.json()).employees as EmployeeHit[]).slice(0, 8));
    }, 250);
    return () => clearTimeout(t);
  }, [q]);

  async function create(e: React.FormEvent) {
    e.preventDefault();
    if (!chosen) return;
    const res = await fetch("/api/admin/portal-accounts", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ employeeId: chosen.id, password }) });
    const data = await res.json();
    if (!res.ok) return push("error", data.error);
    push("success", `Portal account ${data.account.username} created — they must change the password at first sign-in.`);
    setChosen(null);
    setQ("");
    setHits([]);
    setPassword("");
    load();
  }
  async function reset(e: React.FormEvent) {
    e.preventDefault();
    if (!resetFor) return;
    const res = await fetch(`/api/admin/portal-accounts/${resetFor.id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password }) });
    const data = await res.json();
    if (!res.ok) return push("error", data.error);
    push("success", `Temporary password set for ${resetFor.username}; their sessions were ended.`);
    setResetFor(null);
    setPassword("");
    load();
  }
  async function remove(a: Account) {
    if (!confirm(`Delete the portal account "${a.username}"? The employee record is not affected.`)) return;
    const res = await fetch(`/api/admin/portal-accounts/${a.id}`, { method: "DELETE" });
    const data = await res.json();
    if (!res.ok) return push("error", data.error);
    push("success", `${a.username} deleted.`);
    load();
  }

  const pwField = (
    <input type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Temporary password" aria-label="Temporary password" className="w-56 rounded border border-slate-300 px-2 py-1.5" />
  );
  return (
    <div className="space-y-4 p-4 text-xs" data-testid="portal-accounts">
      <p className="text-slate-500">
        Self-service portal logins for {org().shortName} employees (<span className="font-mono">/portal</span>): they see only their own tickets, devices and account. Sign-in follows the employee&rsquo;s real AD/Entra state — disabled, locked, expired, blocked or revoked accounts can&rsquo;t use it.
      </p>
      <form onSubmit={create} className="flex flex-wrap items-center gap-2 rounded border border-slate-200 bg-slate-50 p-3">
        {chosen ? (
          <span className="flex items-center gap-1 rounded bg-white px-2 py-1.5 ring-1 ring-slate-300">
            {chosen.displayName} <span className="font-mono text-slate-500">({chosen.username})</span>
            <button type="button" onClick={() => setChosen(null)} className="ml-1 text-slate-400 hover:text-slate-700" aria-label="Clear employee">
              ×
            </button>
          </span>
        ) : (
          <div className="relative">
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find employee…" aria-label="Find employee" className="w-56 rounded border border-slate-300 px-2 py-1.5" />
            {q.trim().length >= 2 && hits.length > 0 && (
              <div className="absolute z-10 mt-1 w-72 rounded border border-slate-200 bg-white shadow">
                {hits.map((h) => (
                  <button type="button" key={h.id} onClick={() => setChosen(h)} className="block w-full px-2 py-1.5 text-left hover:bg-blue-50">
                    {h.displayName} <span className="text-slate-400">· {h.jobTitle}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        {!resetFor && pwField}
        <button disabled={!chosen || !!resetFor || !checkPassword(password).ok} className="flex items-center gap-1 rounded bg-blue-700 px-3 py-1.5 font-medium text-white disabled:opacity-50">
          <Plus size={12} /> Create portal account
        </button>
        {!resetFor && password && <PasswordRequirements password={password} className="basis-full sm:grid-cols-3" />}
      </form>
      {resetFor && (
        <form onSubmit={reset} className="flex flex-wrap items-center gap-2 rounded border border-amber-200 bg-amber-50 p-3">
          <span>Set a temporary password for {resetFor.username}:</span>
          {pwField}
          <button disabled={!checkPassword(password).ok} className="rounded bg-amber-600 px-3 py-1.5 font-medium text-white disabled:opacity-50">Set password</button>
          <button type="button" onClick={() => setResetFor(null)} className="rounded border border-slate-300 bg-white px-3 py-1.5">
            Cancel
          </button>
          <PasswordRequirements password={password} className="basis-full sm:grid-cols-3" />
        </form>
      )}
      <table className="w-full border-collapse">
        <thead className="bg-slate-100 text-left text-slate-600">
          <tr>
            <th className="px-3 py-2 font-medium">Username</th>
            <th className="px-3 py-2 font-medium">Employee</th>
            <th className="px-3 py-2 font-medium">Status</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {accounts.length === 0 && (
            <tr>
              <td colSpan={4} className="px-3 py-3 text-slate-400">
                No portal accounts yet.
              </td>
            </tr>
          )}
          {accounts.map((a) => (
            <tr key={a.id} className="border-b border-slate-100" data-account={a.username}>
              <td className="px-3 py-1.5 font-mono">{a.username}</td>
              <td className="px-3 py-1.5">
                {a.employee?.displayName} <span className="text-slate-400">· {a.employee?.jobTitle}</span>
              </td>
              <td className="px-3 py-1.5 text-slate-600">
                {a.disabledAt ? "Login disabled" : !a.employee?.adEnabled ? "AD account disabled" : a.employee.adLockedOut ? "Locked out" : a.mustChangePassword ? "Must change password" : "Active"}
              </td>
              <td className="px-3 py-1.5 text-right">
                <button onClick={() => (setResetFor(a), setPassword(""))} className="mr-2 text-blue-700 hover:underline" title="Set temporary password">
                  <KeyRound size={12} />
                </button>
                <button onClick={() => setDisabled(a, !a.disabledAt)} className="mr-2 text-amber-700 hover:underline" title={a.disabledAt ? "Reactivate" : "Disable (blocks sign-in; keeps everything)"} aria-label={`${a.disabledAt ? "Reactivate" : "Disable"} ${a.username}`}>
                  {a.disabledAt ? <UserCheck size={12} /> : <UserX size={12} />}
                </button>
                <button onClick={() => remove(a)} className="mr-2 text-red-600 hover:underline" title="Remove portal login (employee record kept)" aria-label={`Remove portal login ${a.username}`}>
                  <LogOut size={12} />
                </button>
                <button onClick={() => setPurging(a)} className="text-red-700 hover:underline" title="Permanently delete" aria-label={`Permanently delete ${a.username}`}>
                  <Trash2 size={12} />
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {purging && (
        <PermanentDeleteModal
          row={purging}
          onClose={() => setPurging(null)}
          onDone={(msg) => {
            setPurging(null);
            push("success", msg);
            load();
          }}
        />
      )}
    </div>
  );
}
