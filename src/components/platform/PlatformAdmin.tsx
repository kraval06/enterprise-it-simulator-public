"use client";

import { useState } from "react";
import { Loader2, ShieldCheck, ShieldOff, UserX, UserCheck } from "lucide-react";
import { api, ApiError, type AdminAccount, type AdminOverview, type Me } from "./platformApi";

function fmtBytes(n: number) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
const fmtTime = (s: string | null) => (s ? new Date(s).toLocaleString() : "never");
const btn = "inline-flex items-center gap-1 rounded border border-slate-300 bg-white px-2 py-1 text-xs hover:bg-slate-50 disabled:opacity-50";

/**
 * Platform administration: accounts and the installation's totals. No way into anyone's environment: an administrator
 * sees counts and sizes only.
 */
export default function PlatformAdmin({ me, initialAccounts, overview }: { me: Me; initialAccounts: AdminAccount[]; overview: AdminOverview }) {
  const [accounts, setAccounts] = useState(initialAccounts);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function change(a: AdminAccount, path: string, body: unknown) {
    setBusy(a.id);
    setError(null);
    try {
      const row = await api<AdminAccount>(`/admin/accounts/${a.id}/${path}`, { method: "PUT", body });
      setAccounts((list) => list.map((x) => (x.id === row.id ? row : x)));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Something went wrong.");
    } finally {
      setBusy(null);
    }
  }

  const envs = Object.entries(overview.environmentsByStatus);
  return (
    <div className="space-y-5">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold">Platform administration</h1>
          <p className="text-sm text-slate-500">Signed in as {me.email}. Administrators never see the inside of anyone&apos;s environment.</p>
        </div>
        <a className="text-sm text-[#1e3799] underline" href="/platform">Back to my environments</a>
      </div>
      {error && <p role="alert" className="rounded bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
      <section aria-label="Overview" className="grid gap-3 text-sm sm:grid-cols-4">
        <Stat label="Accounts" value={`${overview.accounts}`} hint={`${overview.admins} admin · ${overview.unverified} unconfirmed · ${overview.disabled} disabled`} />
        <Stat label="Environments" value={`${envs.reduce((n, [, v]) => n + v, 0)}`} hint={envs.map(([k, v]) => `${v} ${k.toLowerCase()}`).join(" · ") || "none"} />
        <Stat label="Snapshots" value={`${overview.snapshots}`} hint={fmtBytes(overview.snapshotBytes)} />
        <Stat label="Guest demos" value={String(overview.guests)} hint="live, deleted 24 h after creation" />
        <Stat label="Mail" value={overview.smtpConfigured ? "SMTP" : "outbox only"} hint={`${overview.mailPending} pending · ${overview.mailFailed} failed`} />
      </section>
      <div className="overflow-x-auto">
        <table className="w-full text-left text-sm" aria-label="Accounts">
          <thead className="border-b border-slate-200 text-xs text-slate-500">
            <tr>
              <th className="py-2 pr-3">Account</th>
              <th className="pr-3">Role</th>
              <th className="pr-3">Environments</th>
              <th className="pr-3">Last sign-in</th>
              <th className="pr-3">Last activity · retention</th>
              <th className="pr-3">Status</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {accounts.map((a) => (
              <tr key={a.id} className="border-b border-slate-100" data-account-email={a.email}>
                <td className="py-2 pr-3">
                  <div className="font-medium">{a.displayName}</div>
                  <div className="text-xs text-slate-500">
                    {a.email} {!a.emailVerified && <span className="rounded bg-amber-100 px-1 text-amber-800">unconfirmed</span>}
                  </div>
                </td>
                <td className="pr-3">{a.role === "PLATFORM_ADMIN" ? "Administrator" : "Trainee"}</td>
                <td className="pr-3">{a.environments} · {fmtBytes(a.snapshotBytes)}</td>
                <td className="pr-3 text-xs">{fmtTime(a.lastSignIn)}</td>
                <td className="pr-3 text-xs">
                  {fmtTime(a.lastActivity)} ·{" "}
                  {a.role === "PLATFORM_ADMIN" || a.retentionExempt ? "exempt" : a.retentionAppliesFrom ? "7-day policy" : "not yet reviewed"}
                </td>
                <td className="pr-3">{a.disabled ? <span className="text-red-700">disabled</span> : "active"}</td>
                <td className="space-x-1 whitespace-nowrap py-2 text-right">
                  {busy === a.id && <Loader2 className="inline h-3 w-3 animate-spin" />}
                  {a.role === "PLATFORM_ADMIN" ? (
                    <button className={btn} disabled={busy !== null} onClick={() => change(a, "role", { role: "TRAINEE" })}>
                      <ShieldOff className="h-3 w-3" /> Remove admin
                    </button>
                  ) : (
                    <button className={btn} disabled={busy !== null} onClick={() => change(a, "role", { role: "PLATFORM_ADMIN" })}>
                      <ShieldCheck className="h-3 w-3" /> Make admin
                    </button>
                  )}
                  {a.id !== me.accountId &&
                    (a.disabled ? (
                      <button className={btn} disabled={busy !== null} onClick={() => change(a, "status", { disabled: false })}>
                        <UserCheck className="h-3 w-3" /> Enable
                      </button>
                    ) : (
                      <button className={btn} disabled={busy !== null} onClick={() => change(a, "status", { disabled: true })}>
                        <UserX className="h-3 w-3" /> Disable
                      </button>
                    ))}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="text-xs text-slate-500">
        Disabling an account signs it out everywhere and stops sign-in; its environments are kept. There is always at least one active
        administrator. Every change is recorded in the platform audit log.
      </p>
    </div>
  );
}

function Stat({ label, value, hint }: { label: string; value: string; hint: string }) {
  return (
    <div className="rounded border border-slate-200 p-3">
      <div className="text-xs text-slate-500">{label}</div>
      <div className="text-lg font-semibold">{value}</div>
      <div className="text-xs text-slate-500">{hint}</div>
    </div>
  );
}
