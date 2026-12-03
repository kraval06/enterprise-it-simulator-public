"use client";

import { useCallback, useEffect, useState } from "react";
import { Loader2, RotateCcw, Camera, Trash2, Pencil, Play, LogOut, KeyRound, RefreshCw, Plus, X, Check, Building2, Eye } from "lucide-react";
import { api, ApiError, hardNavigate, type CustomizationPlan, type CustomizationResult, type Environment, type Me, type OrgIdentity, type SimAdminStatus, type Snapshot } from "./platformApi";
import { PASSWORD_POLICY_SUMMARY, passwordPolicyError } from "@/lib/passwordPolicy";
import { ACTIVITY_EXPLAINED, GUEST_NOTICE, RETENTION_NOTICE } from "@/lib/accountPolicy";
import GuestResumeButton from "./GuestResumeButton";

/** Until the server's limits have loaded (SnapshotService: mrta.snapshots.manual-quota). */
const MANUAL_QUOTA = 5;
/** Platform account passwords (AuthService.checkPassword): 12–128 characters. */
const PLATFORM_MIN_PASSWORD = 12;

function fmtBytes(n: number) {
  return n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function fmtTime(s: string | null) {
  return s ? new Date(s).toLocaleString() : "—";
}

const btn = "inline-flex items-center gap-1.5 rounded px-3 py-1.5 text-sm font-medium disabled:opacity-50";
const primary = `${btn} bg-[#1e3799] text-white hover:bg-[#0c2461]`;
const secondary = `${btn} border border-slate-300 bg-white hover:bg-slate-50`;
const danger = `${btn} border border-red-300 bg-white text-red-700 hover:bg-red-50`;
const dangerSolid = `${btn} bg-red-700 text-white hover:bg-red-800`;
const input = "w-full rounded border border-slate-300 px-3 py-1.5 text-sm focus:border-[#1e3799] focus:outline-none";

type Run = (label: string, fn: () => Promise<unknown>, success?: string) => Promise<void>;

/** An inline "are you sure?" strip: what will happen, and the buttons to go ahead or back out. */
function ConfirmStrip({
  message,
  confirmLabel,
  onConfirm,
  onCancel,
  busy,
  children,
  disabled,
}: {
  message: React.ReactNode;
  confirmLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
  busy: boolean;
  children?: React.ReactNode;
  disabled?: boolean;
}) {
  return (
    <div role="alertdialog" aria-label={confirmLabel} className="mt-2 space-y-2 rounded border border-amber-300 bg-amber-50 p-3 text-sm">
      <p className="text-slate-800">{message}</p>
      {children}
      <div className="flex gap-2">
        <button className={dangerSolid} onClick={onConfirm} disabled={busy || disabled}>
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />} {confirmLabel}
        </button>
        <button className={secondary} onClick={onCancel} disabled={busy}>
          <X className="h-4 w-4" /> Cancel
        </button>
      </div>
    </div>
  );
}

/** The trainee's platform home: their environments, the simulated administrator, snapshots, reset and their account. */
export default function PlatformDashboard({ me, initialEnvironments }: { me: Me; initialEnvironments: Environment[] }) {
  const [environments, setEnvironments] = useState(initialEnvironments);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setEnvironments(await api<Environment[]>("/environments"));
  }, []);

  // Provisioning and restores run in the background; poll while any environment is still being prepared.
  useEffect(() => {
    if (!environments.some((e) => e.status === "PROVISIONING" || e.status === "RESTORING" || e.status === "DELETING")) return;
    const t = setInterval(() => refresh().catch(() => undefined), 2000);
    return () => clearInterval(t);
  }, [environments, refresh]);

  const run: Run = async (label, fn, success) => {
    setError(null);
    setNotice(null);
    setBusy(label);
    try {
      await fn();
      if (success) setNotice(success);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Something went wrong.");
    } finally {
      setBusy(null);
    }
  };

  async function signOut() {
    await run("signout", async () => {
      await api("/auth/logout", { method: "POST" });
      hardNavigate("/platform/login");
    });
  }

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold">
            {me.guest ? "Guest demo" : <>Welcome, {me.displayName}</>}
            {me.guest && <span className="ml-2 rounded bg-amber-100 px-1.5 align-middle text-xs font-medium text-amber-900">GUEST</span>}
          </h1>
          <p className="text-sm text-slate-500">{me.guest ? "Temporary guest account (not registered)" : me.email}</p>
        </div>
        <button className={secondary} onClick={signOut} disabled={busy !== null}>
          <LogOut className="h-4 w-4" /> Sign out
        </button>
      </div>
      {error && (
        <p role="alert" className="rounded bg-red-50 px-3 py-2 text-sm text-red-700">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="rounded bg-emerald-50 px-3 py-2 text-sm text-emerald-800">
          {notice}
        </p>
      )}
      {environments.length === 0 && <p className="text-sm text-slate-600">You have no training environment yet. Create one below.</p>}
      {me.guest && <GuestPanel me={me} busy={busy} run={run} />}
      {environments.map((env) => (
        <EnvironmentCard key={env.id} env={env} active={me.activeEnvironmentId === env.id} busy={busy} run={run} refresh={refresh} guest={me.guest} />
      ))}
      {!me.guest && <NewEnvironment busy={busy} run={run} refresh={refresh} />}
      {!me.guest && <AccountPanel me={me} busy={busy} run={run} />}
    </div>
  );
}

function NewEnvironment({ busy, run, refresh }: { busy: string | null; run: Run; refresh: () => Promise<void> }) {
  const [name, setName] = useState("");
  return (
    <section className="rounded-lg border border-dashed border-slate-300 p-4">
      <h2 className="font-semibold">New environment</h2>
      <p className="mt-1 text-xs text-slate-500">A fresh copy of the baseline organization, separate from your other environments.</p>
      <form
        className="mt-3 flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          run(
            "create",
            async () => {
              await api("/environments", { method: "POST", body: { name: name.trim() } });
              setName("");
              await refresh();
            },
            "Building your new environment…"
          );
        }}
      >
        <input className={input} aria-label="New environment name" placeholder="Name, e.g. Practice week 2" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} />
        <button className={primary} disabled={busy !== null || !name.trim()}>
          {busy === "create" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />} Create
        </button>
      </form>
    </section>
  );
}

function GuestPanel({ me, busy, run }: { me: Me; busy: string | null; run: Run }) {
  const [ending, setEnding] = useState(false);
  return (
    <section className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-950" aria-label="Guest demo">
      <p>
        <strong>{GUEST_NOTICE}</strong> This demo and everything in it will be deleted on {fmtTime(me.expiresAt)}. Snapshots, extra
        environments and account settings aren&apos;t available in the demo.
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <a className={primary} href="/platform/register">Create a free account</a>
        {!ending ? (
          <button className={danger} disabled={busy !== null} onClick={() => setEnding(true)}>
            <Trash2 className="h-4 w-4" /> End the demo now
          </button>
        ) : (
          <ConfirmStrip
            message={<>This deletes the demo&apos;s environment and everything you did in it right away.</>}
            confirmLabel="End the demo"
            busy={busy === "end-demo"}
            onCancel={() => setEnding(false)}
            onConfirm={() =>
              run("end-demo", async () => {
                await api("/guest/end", { method: "POST" });
                hardNavigate("/platform/login?demoEnded=1");
              })
            }
          />
        )}
      </div>
    </section>
  );
}

function EnvironmentCard({ env, active, busy, run, refresh, guest = false }: { env: Environment; active: boolean; busy: string | null; run: Run; refresh: () => Promise<void>; guest?: boolean }) {
  const ready = env.status === "READY";
  const [deleting, setDeleting] = useState(false);
  const [typed, setTyped] = useState("");
  // Bumped after a customization so the snapshot list shows the new safety snapshot.
  const [revision, setRevision] = useState(0);
  return (
    <section className="rounded-lg border border-slate-200 p-4" aria-label={`Environment ${env.name}`}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-semibold">
            {env.name}
            {env.kind === "DEVELOPER" && <span className="ml-2 rounded bg-indigo-100 px-1.5 text-xs font-medium text-indigo-800">imported data</span>}
          </h2>
          <p className="text-xs text-slate-500">
            Created {fmtTime(env.createdAt)} · last activity {fmtTime(env.lastActivityAt)}
            {active && " · active in this browser"}
          </p>
        </div>
        <StatusBadge env={env} />
      </div>

      {env.status === "PROVISIONING" && (
        <p className="mt-3 flex items-center gap-2 text-sm text-slate-600">
          <Loader2 className="h-4 w-4 animate-spin" /> Building your organization ({env.provisioningStep ?? "starting"})…
        </p>
      )}
      {env.status === "RESTORING" && (
        <p className="mt-3 flex items-center gap-2 text-sm text-slate-600">
          <Loader2 className="h-4 w-4 animate-spin" /> Restoring…
        </p>
      )}
      {env.status === "FAILED" && (
        <div className="mt-3 space-y-2">
          <p className="text-sm text-red-700">Setting up your environment failed: {env.provisioningError ?? "unknown error"}</p>
          <button
            className={primary}
            disabled={busy !== null}
            onClick={() =>
              run("provision", async () => {
                await api(`/environments/${env.id}/provision`, { method: "POST" });
                await refresh();
              })
            }
          >
            <RefreshCw className="h-4 w-4" /> Try again
          </button>
        </div>
      )}

      {ready && (
        <>
          <div className="mt-4">
            {guest ? (
              <div className="max-w-xs">
                <GuestResumeButton label="Open the simulator" className={primary} />
              </div>
            ) : (
              <button
                className={primary}
                disabled={busy !== null}
                onClick={() =>
                  run("open", async () => {
                    await api(`/environments/${env.id}/activate`, { method: "POST" });
                    hardNavigate("/login");
                  })
                }
              >
                {busy === "open" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />} Open the simulator
              </button>
            )}
          </div>
          {guest ? (
            <p className="mt-3 text-xs text-slate-500">You&apos;re signed in as the demo&apos;s administrator automatically; no password needed.</p>
          ) : (
            <SimAdminPanel env={env} busy={busy} run={run} />
          )}
          {!guest && <CustomizationPanel env={env} busy={busy} run={run} onApplied={() => setRevision((r) => r + 1)} />}
          {!guest && <SnapshotPanel key={revision} env={env} busy={busy} run={run} refresh={refresh} />}
        </>
      )}

      {!guest && (ready || env.status === "FAILED") && (
        <div className="mt-5 border-t border-slate-200 pt-3">
          {!deleting ? (
            <button className={danger} disabled={busy !== null} onClick={() => setDeleting(true)}>
              <Trash2 className="h-4 w-4" /> Delete environment
            </button>
          ) : (
            <ConfirmStrip
              message={
                <>
                  This permanently deletes <strong>{env.name}</strong>, its organization and all of its snapshots. It can&apos;t be undone. Type the
                  environment&apos;s name to confirm.
                </>
              }
              confirmLabel="Delete permanently"
              busy={busy === "delete-env"}
              disabled={typed !== env.name}
              onCancel={() => {
                setDeleting(false);
                setTyped("");
              }}
              onConfirm={() =>
                run(
                  "delete-env",
                  async () => {
                    await api(`/environments/${env.id}`, { method: "DELETE", body: { confirmName: typed } });
                    await refresh();
                  },
                  `Deleted "${env.name}".`
                )
              }
            >
              <input className={input} aria-label="Type the environment name to confirm" value={typed} onChange={(e) => setTyped(e.target.value)} />
            </ConfirmStrip>
          )}
        </div>
      )}
    </section>
  );
}

function StatusBadge({ env }: { env: Environment }) {
  const cls =
    env.status === "READY" ? "bg-emerald-100 text-emerald-800" : env.status === "FAILED" ? "bg-red-100 text-red-800" : "bg-amber-100 text-amber-800";
  return <span className={`rounded px-2 py-0.5 text-xs font-semibold ${cls}`}>{env.status}</span>;
}

function SimAdminPanel({ env, busy, run }: { env: Environment; busy: string | null; run: Run }) {
  const [status, setStatus] = useState<SimAdminStatus | null>(null);
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [open, setOpen] = useState(false);

  useEffect(() => {
    api<SimAdminStatus>(`/environments/${env.id}/sim-admin`).then(setStatus).catch(() => setStatus(null));
  }, [env.id]);

  if (!status) return null;
  const policyError = password ? passwordPolicyError(password) : null;
  const mismatch = confirm.length > 0 && confirm !== password;
  const show = open || !status.passwordSet;

  return (
    <div className="mt-5 rounded border border-slate-200 bg-slate-50 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-sm">
          <span className="font-medium">Simulated administrator:</span> {status.displayName} (<code>{status.username}</code>)
          {!status.passwordSet && <span className="ml-2 rounded bg-amber-100 px-1.5 text-xs text-amber-800">set a password to sign in</span>}
        </div>
        {status.passwordSet && !open && (
          <button className={secondary} onClick={() => setOpen(true)}>
            <KeyRound className="h-4 w-4" /> Reset password
          </button>
        )}
      </div>
      {show && (
        <form
          className="mt-3 grid gap-2 sm:grid-cols-[1fr_1fr_auto]"
          onSubmit={(e) => {
            e.preventDefault();
            run(
              "simadmin",
              async () => {
                setStatus(await api<SimAdminStatus>(`/environments/${env.id}/sim-admin/password`, { method: "PUT", body: { password } }));
                setPassword("");
                setConfirm("");
                setOpen(false);
              },
              `Password set. Open the simulator and sign in as ${status.username}.`
            );
          }}
        >
          <input className={input} type="password" placeholder="New password" aria-label="Simulated administrator password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" />
          <input className={input} type="password" placeholder="Confirm" aria-label="Confirm simulated administrator password" value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="new-password" />
          <button className={primary} disabled={busy !== null || !password || !!policyError || confirm !== password}>
            Set password
          </button>
          <p className="text-xs text-slate-500 sm:col-span-3">
            {policyError ?? (mismatch ? "The passwords don't match." : PASSWORD_POLICY_SUMMARY)} This is the password of the simulated
            organization&apos;s administrator, not your platform password. Setting it also re-enables a disabled administrator sign-in.
          </p>
        </form>
      )}
    </div>
  );
}

const ORG_FIELDS: { key: keyof OrgIdentity; label: string; hint: string }[] = [
  { key: "name", label: "Organization name", hint: "e.g. Bluewater Logistics" },
  { key: "shortName", label: "Short name", hint: "letters and digits, e.g. NST" },
  { key: "emailDomain", label: "Mail domain", hint: "user@<domain>, lower case" },
  { key: "adDomain", label: "Active Directory domain", hint: "OU paths, DC= components, FQDNs" },
  { key: "hostnamePrefix", label: "Computer-name prefix", hint: "upper case, no hyphen: NST → NST-LT0148" },
  { key: "serviceDeskName", label: "Service Desk name", hint: "" },
  { key: "portalName", label: "Self-service portal name", hint: "" },
];

const COUNT_LABELS: [string, string][] = [
  ["emailAddresses", "mail addresses / UPNs"],
  ["distinguishedNames", "distinguished names"],
  ["organizationalUnits", "OU paths"],
  ["computerHostnames", "computer names"],
  ["serverNames", "server names"],
  ["reservations", "reserved computer names"],
  ["fileShares", "file shares"],
  ["driveMaps", "drive maps"],
  ["monitoredDevices", "monitored devices"],
  ["groupPolicies", "group policies"],
  ["certificates", "certificates"],
  ["locations", "locations"],
  ["knowledgeArticles", "knowledge articles"],
  ["openTicketMetadata", "open tickets' metadata"],
  ["openTicketsNoted", "open tickets that get an internal note"],
];

/**
 * Environment customization: rename this environment's simulated organization (names, domains, computer prefix).
 * Preview first (read-only); applying takes a safety snapshot, then renames and verifies in one transaction.
 */
function CustomizationPanel({ env, busy, run, onApplied }: { env: Environment; busy: string | null; run: Run; onApplied: () => void }) {
  const [open, setOpen] = useState(false);
  const [current, setCurrent] = useState<OrgIdentity | null>(null);
  const [form, setForm] = useState<OrgIdentity | null>(null);
  const [plan, setPlan] = useState<CustomizationPlan | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [result, setResult] = useState<CustomizationResult | null>(null);

  const [loaded, setLoaded] = useState(0);
  useEffect(() => {
    api<OrgIdentity>(`/environments/${env.id}/organization`)
      .then((o) => {
        const identity = ORG_FIELDS.reduce((acc, f) => ({ ...acc, [f.key]: o[f.key] }), {} as OrgIdentity);
        setCurrent(identity);
        setForm(identity);
      })
      .catch(() => setCurrent(null));
  }, [env.id, loaded]);

  if (!current || !form) return null;
  const edit = (k: keyof OrgIdentity, v: string) => {
    setForm({ ...form, [k]: v });
    setPlan(null);
    setConfirming(false);
  };
  const canApply = plan !== null && !plan.noop && plan.conflicts.length === 0;

  return (
    <div className="mt-5 rounded border border-slate-200 p-3" aria-label="Customize organization">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-sm">
          <span className="font-medium">Organization:</span> {current.name} ({current.shortName}) · <code>{current.adDomain}</code> ·{" "}
          <code>{current.hostnamePrefix}-</code>
        </div>
        {!open && (
          <button className={secondary} disabled={busy !== null} onClick={() => setOpen(true)}>
            <Building2 className="h-4 w-4" /> Customize
          </button>
        )}
      </div>
      {result && !open && (
        <ul className="mt-2 list-disc pl-5 text-xs text-slate-600" aria-label="Verification">
          {result.verification.map((v) => (
            <li key={v}>{v}</li>
          ))}
        </ul>
      )}
      {open && (
        <div className="mt-3 space-y-3">
          <p className="text-xs text-slate-500">
            Renames this environment&apos;s organization in place: people&apos;s mail addresses, distinguished names and OUs, computer and server
            names, shares, drive maps, policies and other current records. History (audit, event logs, ticket text and comments) is kept as
            written; open tickets that mention an old name get an internal note. Asset tags never change. Other environments are not affected.
          </p>
          <div className="grid gap-2 sm:grid-cols-2">
            {ORG_FIELDS.map((f) => (
              <label key={f.key} className="text-xs text-slate-600">
                {f.label}
                <input className={input} aria-label={f.label} value={form[f.key]} onChange={(e) => edit(f.key, e.target.value)} />
                {f.hint && <span className="text-[11px] text-slate-400">{f.hint}</span>}
              </label>
            ))}
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              className={secondary}
              disabled={busy !== null}
              onClick={() =>
                run("customize-preview", async () => {
                  setResult(null);
                  setPlan(await api<CustomizationPlan>(`/environments/${env.id}/customization/preview`, { method: "POST", body: form }));
                })
              }
            >
              {busy === "customize-preview" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Eye className="h-4 w-4" />} Preview changes
            </button>
            {canApply && !confirming && (
              <button className={primary} disabled={busy !== null} onClick={() => setConfirming(true)}>
                <Check className="h-4 w-4" /> Apply…
              </button>
            )}
            <button
              className={secondary}
              disabled={busy !== null}
              onClick={() => {
                setOpen(false);
                setPlan(null);
                setConfirming(false);
                setForm(current);
              }}
            >
              <X className="h-4 w-4" /> Close
            </button>
          </div>
          {plan && <PlanSummary plan={plan} />}
          {confirming && plan && (
            <ConfirmStrip
              message={
                <>
                  Rename <strong>{plan.from.name}</strong> to <strong>{plan.to.name}</strong> ({plan.counts.totalFieldChanges} field changes)? A
                  safety snapshot of the current state is taken first (it replaces the previous safety snapshot), so you can restore it from the
                  list below. Anyone signed in to the simulator is signed out.
                </>
              }
              confirmLabel="Rename organization"
              busy={busy === "customize-apply"}
              onCancel={() => setConfirming(false)}
              onConfirm={() =>
                run(
                  "customize-apply",
                  async () => {
                    const r = await api<CustomizationResult>(`/environments/${env.id}/customization/apply`, { method: "POST", body: form });
                    setResult(r);
                    setPlan(null);
                    setConfirming(false);
                    setOpen(false);
                    setLoaded((n) => n + 1);
                    onApplied();
                  },
                  `Renamed to ${form.name}. A safety snapshot of the previous state was taken.`
                )
              }
            />
          )}
        </div>
      )}
    </div>
  );
}

function PlanSummary({ plan }: { plan: CustomizationPlan }) {
  if (plan.noop) return <p className="text-sm text-slate-600">Nothing would change: this is the current identity.</p>;
  return (
    <div className="space-y-2 text-sm" aria-label="Customization preview">
      {plan.conflicts.length > 0 ? (
        <div role="alert" className="rounded bg-red-50 px-3 py-2 text-red-700">
          <p className="font-medium">This can&apos;t be applied ({plan.conflicts.length} problem{plan.conflicts.length === 1 ? "" : "s"}):</p>
          <ul className="list-disc pl-5 text-xs">
            {plan.conflicts.slice(0, 10).map((c) => (
              <li key={c}>{c}</li>
            ))}
            {plan.conflicts.length > 10 && <li>…and {plan.conflicts.length - 10} more</li>}
          </ul>
        </div>
      ) : (
        <p className="text-emerald-800">No conflicts. {plan.counts.totalFieldChanges} field change(s) would be made.</p>
      )}
      <ul className="grid gap-x-4 text-xs text-slate-600 sm:grid-cols-2">
        {COUNT_LABELS.filter(([k]) => (plan.counts[k] ?? 0) > 0).map(([k, label]) => (
          <li key={k}>
            {plan.counts[k]} {label}
          </li>
        ))}
      </ul>
      {plan.changes.length > 0 && (
        <details className="text-xs">
          <summary className="cursor-pointer text-slate-600">Examples of changes</summary>
          <ul className="mt-1 space-y-0.5 font-mono text-[11px]">
            {plan.changes.slice(0, 25).map((c) => (
              <li key={`${c.model}.${c.id}.${c.field}`} className="truncate">
                {c.model}.{c.field}: {c.from.slice(0, 60)} → {c.to.slice(0, 60)}
              </li>
            ))}
            {plan.changes.length > 25 && <li>…and {plan.changes.length - 25} more</li>}
          </ul>
        </details>
      )}
      <details className="text-xs">
        <summary className="cursor-pointer text-slate-600">Kept as it is ({plan.notMigrated.length})</summary>
        <ul className="mt-1 list-disc pl-5 text-slate-600">
          {plan.notMigrated.slice(0, 30).map((n) => (
            <li key={n}>{n}</li>
          ))}
          {plan.notMigrated.length > 30 && <li>…and {plan.notMigrated.length - 30} more</li>}
        </ul>
      </details>
    </div>
  );
}

type Pending = { id: string; action: "restore" | "delete" } | { id: "env"; action: "reset" } | null;

function SnapshotPanel({ env, busy, run, refresh }: { env: Environment; busy: string | null; run: Run; refresh: () => Promise<void> }) {
  const [snapshots, setSnapshots] = useState<Snapshot[]>([]);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [editing, setEditing] = useState<{ id: string; name: string; description: string } | null>(null);
  const [pending, setPending] = useState<Pending>(null);
  const load = useCallback(async () => setSnapshots(await api<Snapshot[]>(`/environments/${env.id}/snapshots`)), [env.id]);

  // The limits (count and total size) come from the server's configuration.
  const [limits, setLimits] = useState<{ manualQuota: number; bytesQuota: number } | null>(null);

  useEffect(() => {
    api<Snapshot[]>(`/environments/${env.id}/snapshots`).then(setSnapshots).catch(() => undefined);
    api<{ manualQuota: number; bytesQuota: number }>(`/environments/${env.id}/snapshots/usage`).then(setLimits).catch(() => undefined);
  }, [env.id]);

  const manual = snapshots.filter((s) => s.kind === "MANUAL").length;
  const quota = limits?.manualQuota ?? MANUAL_QUOTA;
  const full = manual >= quota;
  const used = snapshots.reduce((n, s) => n + s.sizeBytes, 0);

  return (
    <div className="mt-5 space-y-3" aria-label="Snapshots">
      <div className="flex items-baseline justify-between">
        <h3 className="font-semibold">Snapshots</h3>
        <span className="text-xs text-slate-500" data-testid="snapshot-quota">
          {manual} of {quota} saved · plus one automatic safety snapshot
          {limits && ` · ${fmtBytes(used)} of ${fmtBytes(limits.bytesQuota)} used`}
        </span>
      </div>
      <form
        className="grid gap-2 sm:grid-cols-[1fr_2fr_auto]"
        onSubmit={(e) => {
          e.preventDefault();
          run(
            "snapshot",
            async () => {
              await api(`/environments/${env.id}/snapshots`, { method: "POST", body: { name: name.trim(), description: description.trim() || null } });
              setName("");
              setDescription("");
              await load();
            },
            "Snapshot saved."
          );
        }}
      >
        <input className={input} aria-label="Snapshot name" placeholder="Name" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} />
        <input className={input} aria-label="Snapshot description" placeholder="Description (optional)" value={description} maxLength={500} onChange={(e) => setDescription(e.target.value)} />
        <button className={primary} disabled={busy !== null || !name.trim() || full}>
          {busy === "snapshot" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Camera className="h-4 w-4" />} Save snapshot
        </button>
      </form>
      {full && <p className="text-xs text-amber-700">You have {quota} saved snapshots. Delete one to save another.</p>}
      {snapshots.length > 0 && (
        <ul className="divide-y divide-slate-200 rounded border border-slate-200">
          {snapshots.map((s) => (
            <li key={s.id} className="p-2 text-sm" data-testid="snapshot" data-snapshot-name={s.name}>
              {editing?.id === s.id ? (
                <form
                  className="grid gap-2 sm:grid-cols-[1fr_2fr_auto_auto]"
                  onSubmit={(e) => {
                    e.preventDefault();
                    run(
                      "rename",
                      async () => {
                        await api(`/environments/${env.id}/snapshots/${s.id}`, {
                          method: "PATCH",
                          body: { name: editing.name.trim(), description: editing.description.trim() || null },
                        });
                        setEditing(null);
                        await load();
                      },
                      "Snapshot updated."
                    );
                  }}
                >
                  <input className={input} aria-label="New snapshot name" value={editing.name} maxLength={80} onChange={(e) => setEditing({ ...editing, name: e.target.value })} />
                  <input
                    className={input}
                    aria-label="New snapshot description"
                    value={editing.description}
                    maxLength={500}
                    placeholder="Description (optional)"
                    onChange={(e) => setEditing({ ...editing, description: e.target.value })}
                  />
                  <button className={primary} disabled={busy !== null || !editing.name.trim()}>
                    <Check className="h-4 w-4" /> Save
                  </button>
                  <button type="button" className={secondary} onClick={() => setEditing(null)}>
                    Cancel
                  </button>
                </form>
              ) : (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="font-medium">
                      {s.name}
                      {s.kind === "SAFETY" && <span className="ml-2 rounded bg-slate-200 px-1.5 text-xs text-slate-700">automatic</span>}
                    </div>
                    {s.description && <div className="text-xs text-slate-600">{s.description}</div>}
                    <div className="text-xs text-slate-500">
                      {fmtTime(s.createdAt)} · {s.rowCount.toLocaleString()} records · {fmtBytes(s.sizeBytes)}
                    </div>
                  </div>
                  <div className="flex gap-1.5">
                    <button className={secondary} disabled={busy !== null} onClick={() => setPending({ id: s.id, action: "restore" })}>
                      <RotateCcw className="h-4 w-4" /> Restore
                    </button>
                    {s.kind === "MANUAL" && (
                      <button
                        className={secondary}
                        disabled={busy !== null}
                        aria-label={`Rename ${s.name}`}
                        title="Rename"
                        onClick={() => setEditing({ id: s.id, name: s.name, description: s.description ?? "" })}
                      >
                        <Pencil className="h-4 w-4" /> Rename
                      </button>
                    )}
                    <button className={danger} disabled={busy !== null} aria-label={`Delete ${s.name}`} title="Delete" onClick={() => setPending({ id: s.id, action: "delete" })}>
                      <Trash2 className="h-4 w-4" /> Delete
                    </button>
                  </div>
                </div>
              )}
              {pending?.id === s.id && pending.action === "restore" && (
                <ConfirmStrip
                  message={
                    <>
                      Restore <strong>{s.name}</strong>? Your environment&apos;s current state is replaced. It is kept as the automatic safety snapshot, so this can be
                      undone. Everyone signed in to this simulator will need to sign in again.
                    </>
                  }
                  confirmLabel="Restore snapshot"
                  busy={busy === "restore"}
                  onCancel={() => setPending(null)}
                  onConfirm={() =>
                    run(
                      "restore",
                      async () => {
                        await api(`/environments/${env.id}/snapshots/${s.id}/restore`, { method: "POST" });
                        setPending(null);
                        await Promise.all([load(), refresh()]);
                      },
                      `Restored "${s.name}". Sign in to the simulator again to continue.`
                    )
                  }
                />
              )}
              {pending?.id === s.id && pending.action === "delete" && (
                <ConfirmStrip
                  message={
                    <>
                      Delete snapshot <strong>{s.name}</strong>? This can&apos;t be undone.
                    </>
                  }
                  confirmLabel="Delete snapshot"
                  busy={busy === "delete"}
                  onCancel={() => setPending(null)}
                  onConfirm={() =>
                    run(
                      "delete",
                      async () => {
                        await api(`/environments/${env.id}/snapshots/${s.id}`, { method: "DELETE" });
                        setPending(null);
                        await load();
                      },
                      `Deleted "${s.name}".`
                    )
                  }
                />
              )}
            </li>
          ))}
        </ul>
      )}
      <div className="rounded border border-red-200 bg-red-50/50 p-3">
        <div className="flex items-center justify-between gap-2">
          <p className="text-xs text-slate-600">
            Reset returns the organization to the original baseline. Your current state is kept as the automatic safety snapshot, so a reset can be undone.
          </p>
          <button className={danger} disabled={busy !== null} onClick={() => setPending({ id: "env", action: "reset" })}>
            <RotateCcw className="h-4 w-4" /> Reset to baseline
          </button>
        </div>
        {pending?.action === "reset" && (
          <ConfirmStrip
            message={
              env.kind === "DEVELOPER" ? (
                <>
                  This environment holds <strong>imported data</strong>. Resetting replaces all of it with the standard baseline organization. It stays recoverable
                  only through the automatic safety snapshot, until your next restore or reset replaces that. Save a snapshot first if you want to keep it.
                </>
              ) : (
                <>Reset the whole environment to the original organization? You&apos;ll set the simulated administrator password again afterwards.</>
              )
            }
            confirmLabel="Reset environment"
            busy={busy === "reset"}
            onCancel={() => setPending(null)}
            onConfirm={() =>
              run("reset", async () => {
                await api(`/environments/${env.id}/reset`, { method: "POST" });
                window.location.reload();
              })
            }
          />
        )}
      </div>
    </div>
  );
}

const EXEMPT_REASONS: Record<string, string> = {
  platform_admin: "Platform Administrator accounts are never deleted for inactivity.",
  protected: "This account holds imported developer data, so it is never deleted for inactivity.",
  not_yet_applied:
    "This account was created before the inactivity policy. It isn't subject to automatic deletion until the operator has reviewed existing accounts; you'll then get the full 7 days from that point.",
};

/** Account settings: the last qualifying activity and how the inactivity policy applies to this account. */
function RetentionDetails({ me }: { me: Me }) {
  const r = me.retention;
  return (
    <div className="mt-4 space-y-1 border-t border-slate-200 pt-3 text-sm" aria-label="Data retention">
      <h3 className="font-semibold">Data retention</h3>
      <p className="text-slate-700">{RETENTION_NOTICE}</p>
      <p className="text-slate-600">
        Last qualifying activity: <strong>{fmtTime(me.lastActivityAt)}</strong>
        {r?.applies && r.deletionAfter && (
          <>
            {" · "}without activity, this account will be deleted after <strong>{fmtTime(r.deletionAfter)}</strong>
          </>
        )}
      </p>
      {r && !r.applies && r.exemptReason && <p className="text-slate-600">{EXEMPT_REASONS[r.exemptReason] ?? ""}</p>}
      <p className="text-xs text-slate-500">{ACTIVITY_EXPLAINED}</p>
    </div>
  );
}

function AccountPanel({ me, busy, run }: { me: Me; busy: string | null; run: Run }) {
  const [open, setOpen] = useState(false);
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [name, setName] = useState(me.displayName);
  const [renaming, setRenaming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deletePassword, setDeletePassword] = useState("");
  const [deleteWord, setDeleteWord] = useState("");
  const short = next.length > 0 && next.length < PLATFORM_MIN_PASSWORD;
  const mismatch = confirm.length > 0 && confirm !== next;
  return (
    <section className="rounded-lg border border-slate-200 p-4" aria-label="Your account">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">Your account</h2>
        <div className="flex flex-wrap gap-2">
          {!renaming && (
            <button className={secondary} disabled={busy !== null} onClick={() => setRenaming(true)}>
              <Pencil className="h-4 w-4" /> Change name
            </button>
          )}
          {!open && (
            <button className={secondary} onClick={() => setOpen(true)}>
              <KeyRound className="h-4 w-4" /> Change password
            </button>
          )}
        </div>
      </div>
      <p className="mt-1 text-sm text-slate-600">
        {me.email}{" "}
        {me.emailVerified ? (
          <span className="rounded bg-emerald-100 px-1.5 text-xs text-emerald-800">confirmed</span>
        ) : (
          <>
            <span className="rounded bg-amber-100 px-1.5 text-xs text-amber-800">not confirmed</span>{" "}
            <button
              className="text-xs text-[#1e3799] underline"
              disabled={busy !== null}
              onClick={() =>
                run("resend", () => api("/auth/verify-email/resend", { method: "POST", body: { email: me.email ?? "" } }), "A new confirmation link was sent to your email address.")
              }
            >
              Send a new confirmation link
            </button>
          </>
        )}
        {me.role === "PLATFORM_ADMIN" && (
          <>
            {" · "}
            <a className="text-[#1e3799] underline" href="/platform/admin">
              Platform administration
            </a>
          </>
        )}
      </p>
      {renaming && (
        <form
          className="mt-3 flex flex-wrap gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            run(
              "rename-account",
              async () => {
                await api("/account", { method: "PATCH", body: { displayName: name } });
                hardNavigate("/platform");
              },
              "Your name was changed."
            );
          }}
        >
          <input className={`${input} max-w-xs`} aria-label="Your name" value={name} onChange={(e) => setName(e.target.value)} maxLength={80} />
          <button className={primary} disabled={busy !== null || !name.trim() || name.trim() === me.displayName}>
            <Check className="h-4 w-4" /> Save name
          </button>
          <button type="button" className={secondary} onClick={() => { setRenaming(false); setName(me.displayName); }}>
            Cancel
          </button>
        </form>
      )}
      {open && (
        <form
          className="mt-3 grid gap-2 sm:grid-cols-3"
          onSubmit={(e) => {
            e.preventDefault();
            run(
              "password",
              async () => {
                await api("/auth/password", { method: "POST", body: { currentPassword: current, newPassword: next } });
                setCurrent("");
                setNext("");
                setConfirm("");
                setOpen(false);
              },
              "Your platform password was changed. Other browsers signed in to your account were signed out."
            );
          }}
        >
          <input className={input} type="password" aria-label="Current password" placeholder="Current password" value={current} onChange={(e) => setCurrent(e.target.value)} autoComplete="current-password" />
          <input className={input} type="password" aria-label="New password" placeholder="New password" value={next} onChange={(e) => setNext(e.target.value)} autoComplete="new-password" />
          <input className={input} type="password" aria-label="Confirm new password" placeholder="Confirm new password" value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="new-password" />
          <p className="text-xs text-slate-500 sm:col-span-3">
            {short ? `At least ${PLATFORM_MIN_PASSWORD} characters.` : mismatch ? "The passwords don't match." : `Your platform password: at least ${PLATFORM_MIN_PASSWORD} characters.`}
          </p>
          <div className="flex gap-2 sm:col-span-3">
            <button className={primary} disabled={busy !== null || !current || !next || short || confirm !== next}>
              {busy === "password" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />} Change password
            </button>
            <button type="button" className={secondary} onClick={() => setOpen(false)}>
              Cancel
            </button>
          </div>
        </form>
      )}
      <RetentionDetails me={me} />
      <div className="mt-4 border-t border-slate-200 pt-3">
        {!deleting ? (
          <button className={danger} disabled={busy !== null} onClick={() => setDeleting(true)}>
            <Trash2 className="h-4 w-4" /> Delete my account
          </button>
        ) : (
          <ConfirmStrip
            message={
              <>
                This permanently deletes your platform account and <strong>every environment you own</strong>, with all their snapshots. It
                can&apos;t be undone. Enter your password and type <strong>DELETE</strong> to confirm.
              </>
            }
            confirmLabel="Delete my account"
            busy={busy === "delete-account"}
            disabled={!deletePassword || deleteWord !== "DELETE"}
            onCancel={() => {
              setDeleting(false);
              setDeletePassword("");
              setDeleteWord("");
            }}
            onConfirm={() =>
              run("delete-account", async () => {
                await api("/account", { method: "DELETE", body: { password: deletePassword, confirmation: deleteWord } });
                hardNavigate("/platform/login?deleted=1");
              })
            }
          >
            <div className="grid gap-2 sm:grid-cols-2">
              <input className={input} type="password" aria-label="Your password" placeholder="Your password" value={deletePassword} onChange={(e) => setDeletePassword(e.target.value)} autoComplete="current-password" />
              <input className={input} aria-label="Type DELETE to confirm" placeholder="Type DELETE" value={deleteWord} onChange={(e) => setDeleteWord(e.target.value)} />
            </div>
          </ConfirmStrip>
        )}
      </div>
    </section>
  );
}
