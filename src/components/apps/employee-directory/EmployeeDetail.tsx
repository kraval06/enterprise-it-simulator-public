"use client";

import { confirmRisk } from "@/store/riskStore";
import { useEffect, useState } from "react";
import { ArrowLeft, LogOut, Lock, LockOpen, Ban, CheckCircle2, KeyRound, Loader2, RefreshCw, ShieldAlert, ShieldCheck } from "lucide-react";
import type { EmployeeDetail as EmployeeDetailType } from "./types";
import { useToastStore } from "@/store/toastStore";
import PasswordRequirements from "@/components/shared/PasswordRequirements";
import { checkPassword } from "@/lib/passwordPolicy";

export default function EmployeeDetail({
  employeeId,
  onBack,
  onChanged,
}: {
  employeeId: string;
  onBack: () => void;
  onChanged: () => void;
}) {
  const [employee, setEmployee] = useState<EmployeeDetailType | null>(null);
  const [tab, setTab] = useState<"overview" | "ad" | "entra" | "hardware" | "tickets">("overview");
  const [busy, setBusy] = useState<string | null>(null);
  const [showMoveOu, setShowMoveOu] = useState(false);
  const [resetOpen, setResetOpen] = useState(false);
  const [ous, setOus] = useState<{ id: string; path: string }[]>([]);
  const [movingOu, setMovingOu] = useState(false);
  const [licenses, setLicenses] = useState<{ id: string; skuName: string; totalSeats: number; assignedSeats: number; available: number }[]>([]);
  const [licenseToAssign, setLicenseToAssign] = useState("");
  const [licenseBusy, setLicenseBusy] = useState(false);
  const push = useToastStore((s) => s.push);
  const [expiryDraft, setExpiryDraft] = useState<string | null>(null);

  /** Account-policy edits (expiration, password never expires) via the same actions endpoint. */
  async function setAccountPolicy(action: "set-account-expiration" | "set-password-never-expires", payload: Record<string, unknown>, message: string) {
    setBusy(action);
    const res = await fetch(`/api/employees/${employeeId}/actions`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, ...payload }) });
    const data = await res.json().catch(() => ({}));
    setBusy(null);
    if (!res.ok) {
      push("error", data.error ?? "Action failed");
      return;
    }
    push("success", message);
    setExpiryDraft(null);
    await load();
  }

  async function loadLicenses() {
    const res = await fetch("/api/licenses");
    if (res.ok) setLicenses((await res.json()).licenses);
  }

  async function changeLicense(licenseId: string, method: "POST" | "DELETE") {
    setLicenseBusy(true);
    const res = await fetch(`/api/employees/${employeeId}/licenses`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ licenseId }),
    });
    const data = await res.json();
    setLicenseBusy(false);
    if (!res.ok) {
      push("error", data.error ?? "License change failed");
      return;
    }
    const sku = licenses.find((l) => l.id === licenseId)?.skuName ?? "License";
    push("success", method === "POST" ? `${sku} assigned.` : `${sku} removed.`);
    setLicenseToAssign("");
    await Promise.all([load(), loadLicenses()]);
    onChanged();
  }

  async function load() {
    const res = await fetch(`/api/employees/${employeeId}`);
    const data = await res.json();
    if (res.ok) setEmployee(data.employee);
  }

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [employeeId]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- lazy fetch when the Entra tab opens
    if (tab === "entra" && licenses.length === 0) loadLicenses();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab]);

  async function moveToOu(organizationalUnitId: string) {
    setMovingOu(true);
    const res = await fetch(`/api/employees/${employeeId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ organizationalUnitId }),
    });
    const data = await res.json();
    setMovingOu(false);
    if (!res.ok) {
      push("error", data.error ?? "Move failed");
      return;
    }
    push("success", "Employee moved to new organizational unit.");
    setShowMoveOu(false);
    await load();
    onChanged();
  }

  async function runAction(
    action:
      | "disable"
      | "enable"
      | "unlock"
      | "reset-password"
      | "sync-entra"
      | "require-mfa-reregistration"
      | "mark-mfa-registered"
      | "block-signin"
      | "unblock-signin"
      | "revoke-sessions",
    extra: Record<string, unknown> = {}
  ) {
    const risky: Partial<Record<typeof action, [string, string]>> = {
      disable: ["DISABLE_AD_ACCOUNT", `Disable ${employee?.displayName}'s account?`],
      "reset-password": ["RESET_PASSWORD", `Reset ${employee?.displayName}'s password?`],
      "revoke-sessions": ["ENTRA_REVOKE_SESSIONS", `Sign ${employee?.displayName} out everywhere?`],
    };
    const risk = risky[action];
    if (risk && !(await confirmRisk(risk[0], risk[1], [employeeId]))) return;
    setBusy(action);
    const res = await fetch(`/api/employees/${employeeId}/actions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, ...extra }),
    });
    const data = await res.json();
    setBusy(null);
    if (!res.ok) {
      push("error", data.error ?? "Action failed");
      return false;
    }
    const labels: Record<string, string> = {
      disable: "AD account disabled and synced to Entra ID.",
      enable: "AD account enabled and synced to Entra ID.",
      unlock: "AD account unlocked.",
      "reset-password": "Password reset. Employee must change password at next logon.",
      "sync-entra": "Entra Connect sync run — AD state pushed to Entra ID.",
      "require-mfa-reregistration": "Employee must re-register MFA before their next sign-in.",
      "mark-mfa-registered": "MFA registration marked complete.",
      "block-signin": "Sign-in blocked by Conditional Access policy.",
      "unblock-signin": "Sign-in restriction removed.",
      "revoke-sessions": "All sign-in sessions revoked — the user must sign in again everywhere.",
    };
    push("success", labels[action]);
    await load();
    onChanged();
    return true;
  }

  if (!employee) {
    return (
      <div className="flex h-full items-center justify-center text-slate-400">
        <Loader2 className="animate-spin" size={20} />
      </div>
    );
  }

  return (
    <div className="relative flex h-full flex-col">
      <div className="flex items-center gap-3 border-b border-slate-200 bg-slate-50 px-4 py-2.5">
        <button onClick={onBack} className="rounded p-1 hover:bg-slate-200">
          <ArrowLeft size={16} />
        </button>
        <div>
          <p className="text-sm font-semibold text-slate-800">{employee.displayName}</p>
          <p className="text-[11px] text-slate-500">
            {employee.jobTitle} · {employee.department?.name ?? "No department"} · {employee.employeeNumber}
          </p>
        </div>
        <div className="ml-auto flex gap-2">
          {employee.adLockedOut && (
            <ActionButton
              icon={LockOpen}
              label="Unlock Account"
              busy={busy === "unlock"}
              onClick={() => runAction("unlock")}
              tone="warning"
            />
          )}
          {employee.adEnabled ? (
            <ActionButton icon={Ban} label="Disable Account" busy={busy === "disable"} onClick={() => runAction("disable")} tone="danger" />
          ) : (
            <ActionButton icon={CheckCircle2} label="Enable Account" busy={busy === "enable"} onClick={() => runAction("enable")} tone="success" />
          )}
          <ActionButton icon={KeyRound} label="Reset Password" busy={busy === "reset-password"} onClick={() => setResetOpen(true)} />
        </div>
      </div>

      {resetOpen && (
        <ResetPasswordDialog
          name={employee.displayName}
          username={employee.username}
          busy={busy === "reset-password"}
          onCancel={() => setResetOpen(false)}
          onSubmit={async (password) => {
            if (await runAction("reset-password", { password })) setResetOpen(false);
          }}
        />
      )}

      <div className="flex gap-1 border-b border-slate-200 bg-white px-4 pt-2 text-xs">
        {(["overview", "ad", "entra", "hardware", "tickets"] as const).map((t) => (
          <button
            key={t}
            onClick={() => setTab(t)}
            className={`rounded-t px-3 py-1.5 font-medium ${
              tab === t ? "border-b-2 border-blue-700 text-blue-700" : "text-slate-500 hover:text-slate-700"
            }`}
          >
            {t === "ad" ? "Active Directory" : t === "entra" ? "Entra ID" : t[0].toUpperCase() + t.slice(1)}
          </button>
        ))}
      </div>

      <div className="mrta-scroll flex-1 overflow-auto p-4 text-sm">
        {showMoveOu && (
          <div className="mb-3 flex items-center gap-2 rounded border border-blue-200 bg-blue-50 p-2 text-xs">
            <span className="font-medium text-slate-700">Move to:</span>
            <select
              onFocus={async () => {
                if (ous.length) return;
                const res = await fetch("/api/ous");
                const data = await res.json();
                if (res.ok) setOus(data.ous);
              }}
              onChange={(e) => e.target.value && moveToOu(e.target.value)}
              disabled={movingOu}
              defaultValue=""
              className="flex-1 rounded border border-slate-300 px-2 py-1"
            >
              <option value="" disabled>
                {movingOu ? "Moving…" : "Select an organizational unit…"}
              </option>
              {ous.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.path}
                </option>
              ))}
            </select>
            <button onClick={() => setShowMoveOu(false)} className="text-slate-500 hover:text-slate-700">
              Cancel
            </button>
          </div>
        )}

        {tab === "overview" && (
          <div className="grid grid-cols-2 gap-4">
            <Field label="Full name" value={employee.displayName} />
            <Field label="Employee ID" value={employee.employeeNumber} />
            <Field label="Email" value={employee.email} />
            <Field label="Username (sAMAccountName)" value={employee.username} />
            <Field label="Job title" value={employee.jobTitle} />
            <Field label="Department" value={employee.department?.name ?? "—"} />
            <Field label="Manager" value={employee.manager?.displayName ?? "—"} />
            <Field label="Office location" value={employee.officeLocation} />
            <Field label="Phone extension" value={employee.phoneExtension} />
            <Field label="Employment status" value={employee.employmentStatus} />
            <div>
              <p className="text-[11px] font-medium text-slate-500">Organizational unit</p>
              <div className="flex items-center gap-2">
                <p className="text-sm text-slate-800">{employee.organizationalUnit?.path ?? "—"}</p>
                <button
                  onClick={() => setShowMoveOu(true)}
                  className="rounded border border-slate-300 px-1.5 py-0.5 text-[10px] text-slate-600 hover:bg-slate-100"
                >
                  Move…
                </button>
              </div>
            </div>
            <Field label="Direct reports" value={String(employee.reports.length)} />
          </div>
        )}

        {tab === "ad" && (
          <div className="grid grid-cols-2 gap-4">
            <Field label="Distinguished name" value={employee.adDistinguishedName ?? "—"} mono />
            <Field
              label="Account status"
              value={employee.adEnabled ? "Enabled" : "Disabled"}
              valueClass={employee.adEnabled ? "text-emerald-600" : "text-slate-500"}
            />
            <Field
              label="Lockout status"
              value={employee.adLockedOut ? "Locked out" : "Not locked out"}
              valueClass={employee.adLockedOut ? "text-red-600" : "text-emerald-600"}
            />
            <Field label="Bad password count" value={String(employee.adBadPasswordCount)} />
            <Field label="Password last set" value={new Date(employee.adPasswordLastSet).toLocaleString()} />
            <Field
              label="Password expires"
              value={
                employee.accountStatus.passwordExpires
                  ? `${new Date(employee.accountStatus.passwordExpires).toLocaleDateString()}${employee.accountStatus.passwordExpired ? " (expired)" : ""} · ${employee.accountStatus.maxPasswordAgeDays}-day max age from "${employee.accountStatus.passwordPolicy}"`
                  : employee.adPasswordNeverExpires
                    ? "Never (password never expires)"
                    : "Never (no password-age policy applies to this OU)"
              }
              valueClass={employee.accountStatus.passwordExpired ? "text-red-600" : undefined}
            />
            <div>
              <p className="text-[11px] font-medium text-slate-500">Password never expires</p>
              <label className="mt-0.5 flex items-center gap-2 text-sm text-slate-800">
                <input
                  type="checkbox"
                  checked={employee.adPasswordNeverExpires}
                  disabled={busy === "set-password-never-expires"}
                  onChange={(e) => setAccountPolicy("set-password-never-expires", { value: e.target.checked }, e.target.checked ? "Password set to never expire." : "Password expiration policy applies again.")}
                />
                {employee.adPasswordNeverExpires ? "Yes" : "No"}
              </label>
            </div>
            <div>
              <p className="text-[11px] font-medium text-slate-500">Account expires</p>
              {expiryDraft === null ? (
                <div className="flex items-center gap-2">
                  <p className={`text-sm ${employee.accountStatus.accountExpired ? "text-red-600" : "text-slate-800"}`}>
                    {employee.adAccountExpires ? `${new Date(employee.adAccountExpires).toLocaleDateString()}${employee.accountStatus.accountExpired ? " (expired)" : ""}` : "Never"}
                  </p>
                  <button onClick={() => setExpiryDraft(employee.adAccountExpires ? employee.adAccountExpires.slice(0, 10) : "")} className="rounded border border-slate-300 px-1.5 py-0.5 text-[10px] text-slate-600 hover:bg-slate-100">
                    Change…
                  </button>
                </div>
              ) : (
                <div className="flex flex-wrap items-center gap-1.5">
                  <input type="date" value={expiryDraft} onChange={(e) => setExpiryDraft(e.target.value)} aria-label="Account expiration date" className="h-7 rounded border border-slate-300 px-1 text-xs" />
                  <button disabled={!expiryDraft || busy === "set-account-expiration"} onClick={() => setAccountPolicy("set-account-expiration", { expires: expiryDraft }, `Account now expires at the end of ${new Date(`${expiryDraft}T12:00:00`).toLocaleDateString()}.`)} className="rounded bg-blue-700 px-2 py-0.5 text-[11px] text-white disabled:opacity-50">
                    Save
                  </button>
                  <button disabled={busy === "set-account-expiration"} onClick={() => setAccountPolicy("set-account-expiration", { expires: null }, "Account set to never expire.")} className="rounded border border-slate-300 px-2 py-0.5 text-[11px]">
                    Never
                  </button>
                  <button onClick={() => setExpiryDraft(null)} className="px-1 text-[11px] text-slate-500 hover:underline">
                    Cancel
                  </button>
                </div>
              )}
            </div>
            <Field
              label="Can sign in"
              value={employee.accountStatus.canSignIn ? "Yes" : `No — ${employee.accountStatus.reasons.join("; ")}`}
              valueClass={employee.accountStatus.canSignIn ? "text-emerald-600" : "text-red-600"}
            />
            <Field label="Last logon" value={employee.adLastLogon ? new Date(employee.adLastLogon).toLocaleString() : "Never recorded"} />
            <div className="col-span-2">
              <p className="mb-1 text-xs font-medium text-slate-500">Security group memberships</p>
              <div className="flex flex-wrap gap-1.5">
                {employee.groupMemberships.length === 0 && <span className="text-xs text-slate-400">No group memberships</span>}
                {employee.groupMemberships.map((m) => (
                  <span key={m.group.id} className="rounded bg-slate-100 px-2 py-0.5 text-[11px] text-slate-600">
                    {m.group.name}
                  </span>
                ))}
              </div>
            </div>
          </div>
        )}

        {tab === "entra" && (
          <div className="grid grid-cols-2 gap-4">
            <div className="col-span-2 flex flex-wrap gap-2 rounded border border-slate-200 bg-slate-50 p-2">
              <ActionButton icon={RefreshCw} label="Sync Now" busy={busy === "sync-entra"} onClick={() => runAction("sync-entra")} />
              {employee.entraMfaRegistered ? (
                <ActionButton
                  icon={ShieldAlert}
                  label="Require MFA Re-registration"
                  busy={busy === "require-mfa-reregistration"}
                  onClick={() => runAction("require-mfa-reregistration")}
                  tone="warning"
                />
              ) : (
                <ActionButton
                  icon={ShieldCheck}
                  label="Mark MFA Registered"
                  busy={busy === "mark-mfa-registered"}
                  onClick={() => runAction("mark-mfa-registered")}
                  tone="success"
                />
              )}
              {employee.entraSignInBlocked ? (
                <ActionButton
                  icon={CheckCircle2}
                  label="Unblock Sign-in"
                  busy={busy === "unblock-signin"}
                  onClick={() => runAction("unblock-signin")}
                  tone="success"
                />
              ) : (
                <ActionButton
                  icon={Ban}
                  label="Block Sign-in (Conditional Access)"
                  busy={busy === "block-signin"}
                  onClick={() => runAction("block-signin")}
                  tone="danger"
                />
              )}
              <ActionButton icon={LogOut} label="Revoke sessions" busy={busy === "revoke-sessions"} onClick={() => runAction("revoke-sessions")} tone="warning" />
            </div>
            <Field label="Sync status" value={employee.entraSynced ? "Synchronized" : "Pending initial sync"} />
            <Field label="Entra object ID" value={employee.entraObjectId ?? "—"} mono />
            <Field
              label="Sign-in status"
              value={employee.entraEnabled ? "Allowed" : "Blocked"}
              valueClass={employee.entraEnabled ? "text-emerald-600" : "text-red-600"}
            />
            <Field label="Last sync" value={employee.entraLastSync ? new Date(employee.entraLastSync).toLocaleString() : "Never"} />
            <Field label="MFA registered" value={employee.entraMfaRegistered ? "Yes" : "No"} />
            <Field label="Sessions revoked" value={employee.entraSessionsRevokedAt ? new Date(employee.entraSessionsRevokedAt).toLocaleString() : "Never"} />
            <Field label="Directory roles" value={employee.entraRoles.length ? employee.entraRoles.map((r) => r.roleName).join(", ") : "None"} />
            <Field
              label="Conditional Access"
              value={employee.entraSignInBlocked ? "Blocked by policy" : "No restrictions"}
              valueClass={employee.entraSignInBlocked ? "text-red-600" : "text-slate-600"}
            />
            <div className="col-span-2">
              <p className="mb-1 text-xs font-medium text-slate-500">Assigned licenses</p>
              <div className="flex flex-wrap gap-1.5">
                {employee.licenseAssignments.length === 0 && <span className="text-xs text-slate-400">No licenses assigned</span>}
                {employee.licenseAssignments.map((l) => (
                  <span key={l.license.id} className="flex items-center gap-1 rounded bg-blue-50 px-2 py-0.5 text-[11px] text-blue-700">
                    {l.license.skuName}
                    <button
                      onClick={() => changeLicense(l.license.id, "DELETE")}
                      disabled={licenseBusy}
                      aria-label={`Remove ${l.license.skuName}`}
                      className="text-blue-400 hover:text-red-600"
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
              <div className="mt-2 flex items-center gap-2">
                <select
                  value={licenseToAssign}
                  onChange={(e) => setLicenseToAssign(e.target.value)}
                  aria-label="License to assign"
                  className="rounded border border-slate-300 px-1.5 py-1 text-xs"
                >
                  <option value="">Assign a license…</option>
                  {licenses
                    .filter((l) => !employee.licenseAssignments.some((a) => a.license.id === l.id))
                    .map((l) => (
                      <option key={l.id} value={l.id} disabled={l.available <= 0}>
                        {l.skuName} ({l.available} of {l.totalSeats} seats free)
                      </option>
                    ))}
                </select>
                <button
                  onClick={() => changeLicense(licenseToAssign, "POST")}
                  disabled={!licenseToAssign || licenseBusy}
                  className="rounded bg-blue-700 px-2 py-1 text-[11px] font-medium text-white disabled:opacity-50"
                >
                  Assign
                </button>
              </div>
            </div>
            <div className="col-span-2">
              <p className="mb-1 text-xs font-medium text-slate-500">Recent sign-in activity</p>
              {employee.signInLogs.length === 0 && <span className="text-xs text-slate-400">No sign-in history recorded</span>}
              <div className="space-y-1">
                {employee.signInLogs.map((log) => (
                  <div key={log.id} className="flex items-center justify-between rounded border border-slate-100 px-2 py-1 text-[11px]">
                    <span>{new Date(log.timestamp).toLocaleString()}</span>
                    <span>{log.application}</span>
                    <span>{log.location}</span>
                    <span className={log.result === "Success" ? "text-emerald-600" : "text-red-600"}>
                      {log.result}
                      {log.failureReason ? ` — ${log.failureReason}` : ""}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}

        {tab === "hardware" && (
          <div className="space-y-4">
            <div>
              <p className="mb-1 text-xs font-medium text-slate-500">Assigned devices</p>
              {employee.devices.length === 0 && <p className="text-xs text-slate-400">No devices assigned.</p>}
              {employee.devices.map((d) => (
                <div key={d.id} className="flex justify-between rounded border border-slate-100 px-2 py-1 text-xs">
                  <span>{d.hostname}</span>
                  <span className="text-slate-500">{d.deviceType.replaceAll("_", " ")}</span>
                  <span className={d.onlineStatus === "ONLINE" ? "text-emerald-600" : "text-slate-400"}>{d.onlineStatus}</span>
                </div>
              ))}
            </div>
            <div>
              <p className="mb-1 text-xs font-medium text-slate-500">Assigned assets</p>
              {employee.assets.length === 0 && <p className="text-xs text-slate-400">No assets assigned.</p>}
              {employee.assets.map((a) => (
                <div key={a.id} className="flex justify-between rounded border border-slate-100 px-2 py-1 text-xs">
                  <span>{a.assetTag}</span>
                  <span className="text-slate-500">
                    {a.manufacturer} {a.model}
                  </span>
                  <span className="text-slate-500">{a.category}</span>
                  <span>{a.status}</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {tab === "tickets" && (
          <div className="space-y-1">
            {employee.ticketsRequested.length === 0 && <p className="text-xs text-slate-400">No tickets on file.</p>}
            {employee.ticketsRequested.map((t) => (
              <div key={t.id} className="flex justify-between rounded border border-slate-100 px-2 py-1.5 text-xs">
                <span className="font-mono text-slate-500">{t.number}</span>
                <span className="flex-1 px-2">{t.shortDescription}</span>
                <span className="text-slate-500">{t.priority}</span>
                <span>{t.status.replaceAll("_", " ")}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function Field({
  label,
  value,
  mono,
  valueClass,
}: {
  label: string;
  value: string;
  mono?: boolean;
  valueClass?: string;
}) {
  return (
    <div>
      <p className="text-[11px] font-medium text-slate-500">{label}</p>
      <p className={`text-sm text-slate-800 ${mono ? "font-mono text-xs" : ""} ${valueClass ?? ""}`}>{value}</p>
    </div>
  );
}

/** AD "Reset Password": the new password must meet the shared policy (checked here and on the server). */
function ResetPasswordDialog({ name, username, busy, onCancel, onSubmit }: { name: string; username: string; busy: boolean; onCancel: () => void; onSubmit: (password: string) => void }) {
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const mismatch = confirm.length > 0 && password !== confirm;
  return (
    <div className="absolute inset-0 z-50 flex items-center justify-center bg-black/30 p-4">
      <form
        role="dialog"
        aria-label={`Reset password for ${name}`}
        data-testid="reset-password-dialog"
        onSubmit={(e) => {
          e.preventDefault();
          onSubmit(password);
        }}
        className="w-full max-w-sm rounded-lg bg-white p-4 text-xs text-slate-800 shadow-2xl"
      >
        <h3 className="mb-1 flex items-center gap-1.5 text-sm font-semibold"><KeyRound size={14} className="text-blue-700" /> Reset Password</h3>
        <p className="mb-3 text-slate-500">{name} ({username}) must change it at next logon. The change syncs to Entra ID.</p>
        <div className="grid gap-2">
          <input type="password" autoComplete="new-password" autoFocus value={password} onChange={(e) => setPassword(e.target.value)} placeholder="New password" aria-label="New password" className="h-8 rounded border border-slate-300 px-2" />
          <input type="password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} placeholder="Confirm password" aria-label="Confirm password" className="h-8 rounded border border-slate-300 px-2" />
          <PasswordRequirements password={password} />
          {mismatch && <p className="text-red-600">The passwords don&rsquo;t match.</p>}
        </div>
        <div className="mt-4 flex justify-end gap-2">
          <button type="button" onClick={onCancel} className="rounded border border-slate-300 px-3 py-1.5 hover:bg-slate-50">Cancel</button>
          <button type="submit" disabled={busy || !checkPassword(password).ok || password !== confirm} className="flex items-center gap-1.5 rounded bg-blue-700 px-3 py-1.5 font-medium text-white disabled:opacity-50">
            {busy && <Loader2 size={12} className="animate-spin" />} Reset password
          </button>
        </div>
      </form>
    </div>
  );
}

function ActionButton({
  icon: Icon,
  label,
  onClick,
  busy,
  tone = "default",
}: {
  icon: typeof Lock;
  label: string;
  onClick: () => void;
  busy?: boolean;
  tone?: "default" | "danger" | "success" | "warning";
}) {
  const tones: Record<string, string> = {
    default: "bg-slate-700 hover:bg-slate-800",
    danger: "bg-red-600 hover:bg-red-700",
    success: "bg-emerald-600 hover:bg-emerald-700",
    warning: "bg-amber-600 hover:bg-amber-700",
  };
  return (
    <button
      onClick={onClick}
      disabled={busy}
      className={`flex items-center gap-1.5 rounded px-2.5 py-1.5 text-xs font-medium text-white disabled:opacity-60 ${tones[tone]}`}
    >
      {busy ? <Loader2 size={12} className="animate-spin" /> : <Icon size={12} />}
      {label}
    </button>
  );
}
