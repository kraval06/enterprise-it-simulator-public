"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import PasswordRequirements from "@/components/shared/PasswordRequirements";
import { checkPassword } from "@/lib/passwordPolicy";
import { useRouter } from "next/navigation";
import { ArrowLeft, Check, CheckCircle2, FolderLock, FolderOpen, KeyRound, Laptop, LogOut, Plus, RotateCcw, Send, ShieldCheck, Ticket } from "lucide-react";
import { Approvals, MyFiles, RequestAccess, useApprovals } from "@/components/portal/PortalShares";
import { STATUS_LABELS, type TicketStatusValue } from "@/lib/ticketOrdering";
import TicketActivityTimeline from "@/components/shared/TicketActivityTimeline";
import { org } from "@/lib/org";

interface TicketRow {
  id: string;
  number: string;
  type: string;
  shortDescription: string;
  status: TicketStatusValue;
  priority: string;
  createdAt: string;
  updatedAt: string;
}
interface TicketView extends Omit<TicketRow, "updatedAt"> {
  description: string;
  category: string;
  device: string | null;
  assignedTo: string | null;
  resolvedAt: string | null;
  closedAt: string | null;
  autoCloseAt: string | null;
  archived: boolean;
  tracking: { mode: "AUTOMATIC" | "MANUAL"; label: string };
  resolutionNotes: string | null;
  resolvedBy: string | null;
  fixedBy: string | null;
  canReopen: boolean;
  reopenCount: number;
  comments: { id: string; authorName: string; authorType: string; body: string; createdAt: string }[];
}
interface Overview {
  mustChangePassword: false;
  profile: { displayName: string; jobTitle: string; department: string | null; email: string; username: string; officeLocation: string; phoneExtension: string; manager: string | null };
  account: { passwordLastSet: string; passwordExpires: string | null; passwordExpired: boolean; mfaRegistered: boolean; licenses: string[] };
  devices: { id: string; hostname: string; deviceType: string; osVersion: string; onlineStatus: string; complianceStatus: string; lastCheckIn: string | null }[];
  tickets: TicketRow[];
}

const CATEGORIES = ["Hardware", "Software", "Account Access", "Network", "Printing", "Email", "Other"];
const OPEN = new Set(["NEW", "ASSIGNED", "IN_PROGRESS", "PENDING_USER", "PENDING_VENDOR", "PENDING_APPROVAL", "REOPENED"]);

/** Employee self-service portal: own tickets, new requests, own devices, account and password. */
export default function PortalApp({ displayName }: { displayName: string }) {
  const router = useRouter();
  const [data, setData] = useState<Overview | { mustChangePassword: true } | null>(null);
  const [view, setView] = useState<{ kind: "home" } | { kind: "ticket"; id: string } | { kind: "new" } | { kind: "password" } | { kind: "files" } | { kind: "access" } | { kind: "approvals" }>({ kind: "home" });
  const { approvals, setApprovals, reload: reloadApprovals } = useApprovals();
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    const res = await fetch("/api/portal/me").catch(() => null);
    if (!res) return;
    if (res.status === 401) {
      const body = await res.json().catch(() => ({}));
      router.push(`/login?reason=${encodeURIComponent(body.error ?? "Signed out")}`);
      return;
    }
    if (res.ok) setData(await res.json());
  }, [router]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load on mount
    load();
  }, [load]);

  async function signOut() {
    await fetch("/api/auth/logout", { method: "POST" });
    router.push("/login");
  }

  return (
    <div className="min-h-screen bg-slate-50 text-slate-800">
      <header className="bg-[#0c2461] text-white">
        <div className="mx-auto flex max-w-5xl items-center justify-between px-4 py-3">
          <button onClick={() => setView({ kind: "home" })} className="flex items-center gap-2 font-semibold">
            <ShieldCheck size={18} /> {org().portalName}
          </button>
          <div className="flex items-center gap-3 text-sm">
            <span className="hidden sm:inline">{displayName}</span>
            <button onClick={signOut} className="flex items-center gap-1 rounded px-2 py-1 hover:bg-white/10">
              <LogOut size={14} /> Sign out
            </button>
          </div>
        </div>
      </header>
      <main className="mx-auto max-w-5xl px-4 py-6">
        {notice && <p className="mb-4 rounded border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-800">{notice}</p>}
        {!data && <p className="text-sm text-slate-500">Loading…</p>}
        {data?.mustChangePassword && (
          <div className="mx-auto max-w-md">
            <h1 className="mb-1 text-lg font-semibold">Change your password</h1>
            <p className="mb-4 text-sm text-slate-600">Your password was set by IT. Choose a new one to continue.</p>
            <PasswordForm
              onDone={() => {
                setNotice("Password changed.");
                load();
              }}
            />
          </div>
        )}
        {data && !data.mustChangePassword && view.kind === "home" && <Home data={data} open={(id) => setView({ kind: "ticket", id })} newRequest={() => setView({ kind: "new" })} password={() => setView({ kind: "password" })} files={() => setView({ kind: "files" })} access={() => setView({ kind: "access" })} approvals={approvals?.length ? () => (reloadApprovals(), setView({ kind: "approvals" })) : null} pendingApprovals={approvals?.length ?? 0} />}
        {data && !data.mustChangePassword && view.kind === "files" && (
          <div>
            <BackLink back={() => setView({ kind: "home" })} />
            <h1 className="mb-1 text-lg font-semibold">My files</h1>
            <p className="mb-3 text-sm text-slate-600">Your shared drives as they appear on your computer. You can open, create, rename, copy, move and delete files wherever you have Modify access.</p>
            <MyFiles />
          </div>
        )}
        {data && !data.mustChangePassword && view.kind === "access" && (
          <div>
            <BackLink back={() => setView({ kind: "home" })} />
            <h1 className="mb-3 text-lg font-semibold">Request shared drive access</h1>
            <RequestAccess
              created={(t) => {
                setNotice(`${t.number} submitted and sent for approval.`);
                load();
                setView({ kind: "ticket", id: t.id });
              }}
            />
          </div>
        )}
        {data && !data.mustChangePassword && view.kind === "approvals" && (
          <div>
            <BackLink back={() => (setView({ kind: "home" }), load())} />
            <h1 className="mb-3 text-lg font-semibold">Access requests waiting for your approval</h1>
            <Approvals approvals={approvals} setApprovals={setApprovals} />
          </div>
        )}
        {data && !data.mustChangePassword && view.kind === "ticket" && <TicketPage id={view.id} back={() => (setView({ kind: "home" }), load())} />}
        {data && !data.mustChangePassword && view.kind === "new" && (
          <NewRequest
            devices={data.devices}
            back={() => setView({ kind: "home" })}
            created={(t) => {
              setNotice(`${t.number} submitted. The ${org().serviceDeskName} will be in touch.`);
              load();
              setView({ kind: "ticket", id: t.id });
            }}
          />
        )}
        {data && !data.mustChangePassword && view.kind === "password" && (
          <div className="max-w-md">
            <BackLink back={() => setView({ kind: "home" })} />
            <h1 className="mb-4 text-lg font-semibold">Change password</h1>
            <PasswordForm
              onDone={() => {
                setNotice("Password changed. Your other sign-ins were ended.");
                setView({ kind: "home" });
                load();
              }}
            />
          </div>
        )}
      </main>
    </div>
  );
}

function PortalNotifications() {
  const [items, setItems] = useState<{ id: string; title: string; body: string; createdAt: string; readAt: string | null }[]>([]);
  useEffect(() => {
    let alive = true;
    const load = () => fetch("/api/portal/notifications").then((r) => (r.ok ? r.json() : null)).then((d) => alive && d && setItems(d.notifications)).catch(() => undefined);
    load();
    const t = setInterval(load, 20_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, []);
  async function dismiss(id: string) {
    const res = await fetch("/api/portal/notifications", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id }) });
    if (res.ok) setItems((await res.json()).notifications);
  }
  const unread = items.filter((n) => !n.readAt);
  if (!unread.length) return null;
  return (
    <div className="mb-4 space-y-2" data-testid="portal-notifications">
      {unread.map((n) => (
        <div key={n.id} className="rounded border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
          <p className="font-medium">{n.title}</p>
          <p>{n.body}</p>
          <button onClick={() => dismiss(n.id)} className="mt-1 text-xs underline">Dismiss</button>
        </div>
      ))}
    </div>
  );
}

function BackLink({ back }: { back: () => void }) {
  return (
    <button onClick={back} className="mb-3 flex items-center gap-1 text-sm text-blue-700 hover:underline">
      <ArrowLeft size={14} /> Back
    </button>
  );
}

function StatusBadge({ status }: { status: TicketStatusValue }) {
  const tone = status === "RESOLVED" || status === "CLOSED" ? "bg-emerald-100 text-emerald-800" : status === "PENDING_USER" ? "bg-amber-100 text-amber-800" : "bg-blue-100 text-blue-800";
  return <span className={`rounded px-2 py-0.5 text-xs font-medium ${tone}`}>{status === "PENDING_USER" ? "Waiting on you" : STATUS_LABELS[status]}</span>;
}

function Home({ data, open, newRequest, password, files, access, approvals, pendingApprovals }: { data: Overview; open: (id: string) => void; newRequest: () => void; password: () => void; files: () => void; access: () => void; approvals: (() => void) | null; pendingApprovals: number }) {
  const [showClosed, setShowClosed] = useState(false);
  const tickets = data.tickets.filter((t) => showClosed || OPEN.has(t.status));
  const p = data.profile;
  const a = data.account;
  return (
    <div className="grid gap-6 md:grid-cols-[1fr_18rem]">
      <section>
        <PortalNotifications />
        <div className="mb-3 flex items-center justify-between">
          <h1 className="flex items-center gap-2 text-lg font-semibold">
            <Ticket size={18} /> My requests
          </h1>
          <button onClick={newRequest} className="flex items-center gap-1 rounded bg-blue-700 px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-800">
            <Plus size={14} /> New request
          </button>
        </div>
        <div className="mb-3 flex flex-wrap gap-2 text-sm">
          <button onClick={files} className="flex items-center gap-1 rounded border border-slate-300 bg-white px-3 py-1.5 hover:bg-slate-50">
            <FolderOpen size={14} /> My files
          </button>
          <button onClick={access} className="flex items-center gap-1 rounded border border-slate-300 bg-white px-3 py-1.5 hover:bg-slate-50">
            <FolderLock size={14} /> Request shared drive access
          </button>
          {approvals && (
            <button onClick={approvals} className="flex items-center gap-1 rounded border border-amber-300 bg-amber-50 px-3 py-1.5 text-amber-900 hover:bg-amber-100">
              <Check size={14} /> Approvals ({pendingApprovals})
            </button>
          )}
        </div>
        <label className="mb-2 flex items-center gap-1.5 text-xs text-slate-500">
          <input type="checkbox" checked={showClosed} onChange={(e) => setShowClosed(e.target.checked)} /> Show resolved and closed
        </label>
        <div className="divide-y divide-slate-100 rounded border border-slate-200 bg-white" data-testid="portal-tickets">
          {tickets.length === 0 && <p className="p-4 text-sm text-slate-500">No {showClosed ? "" : "open "}requests.</p>}
          {tickets.map((t) => (
            <button key={t.id} onClick={() => open(t.id)} className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-slate-50">
              <span className="w-24 shrink-0 font-mono text-xs text-slate-500">{t.number}</span>
              <span className="flex-1 text-sm">{t.shortDescription}</span>
              <StatusBadge status={t.status} />
            </button>
          ))}
        </div>
      </section>
      <aside className="space-y-4">
        <div className="rounded border border-slate-200 bg-white p-4 text-sm" data-testid="portal-account">
          <p className="font-semibold">{p.displayName}</p>
          <p className="text-slate-500">{p.jobTitle}{p.department ? ` · ${p.department}` : ""}</p>
          <dl className="mt-3 space-y-1 text-xs text-slate-600">
            <div>{p.email}</div>
            <div>Sign-in name: {p.username}</div>
            <div>{p.officeLocation} · ext. {p.phoneExtension}</div>
            {p.manager && <div>Manager: {p.manager}</div>}
          </dl>
          <div className="mt-3 border-t border-slate-100 pt-3 text-xs text-slate-600">
            <p>Password last changed {new Date(a.passwordLastSet).toLocaleDateString()}</p>
            <p className={a.passwordExpired ? "text-red-700" : ""}>{a.passwordExpires ? `${a.passwordExpired ? "Expired" : "Expires"} ${new Date(a.passwordExpires).toLocaleDateString()}` : "Password never expires"}</p>
            <p>MFA {a.mfaRegistered ? "registered" : "not registered — IT will help you set it up"}</p>
            {a.licenses.length > 0 && <p>Licenses: {a.licenses.join(", ")}</p>}
            <button onClick={password} className="mt-2 flex items-center gap-1 text-blue-700 hover:underline">
              <KeyRound size={12} /> Change password
            </button>
          </div>
        </div>
        <div className="rounded border border-slate-200 bg-white p-4 text-sm" data-testid="portal-devices">
          <p className="mb-2 flex items-center gap-1.5 font-semibold">
            <Laptop size={14} /> My devices
          </p>
          {data.devices.length === 0 && <p className="text-xs text-slate-500">No devices assigned to you.</p>}
          {data.devices.map((d) => (
            <div key={d.id} className="mb-2 text-xs">
              <p className="font-mono font-medium">{d.hostname}</p>
              <p className="text-slate-500">
                {d.deviceType.replace("WINDOWS_", "").toLowerCase()} · {d.osVersion} · {d.onlineStatus.toLowerCase()} · {d.complianceStatus === "COMPLIANT" ? "compliant" : d.complianceStatus.toLowerCase().replaceAll("_", " ")}
              </p>
            </div>
          ))}
        </div>
      </aside>
    </div>
  );
}

function TicketPage({ id, back }: { id: string; back: () => void }) {
  const [t, setT] = useState<TicketView | null>(null);
  const [reply, setReply] = useState("");
  const [reopening, setReopening] = useState(false);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const seenStatus = useRef<string | null>(null);
  useEffect(() => {
    let live = true;
    const fetchTicket = () =>
      fetch(`/api/portal/tickets/${id}`)
        .then((r) => r.json())
        .then((d) => live && (d.ticket ? setT(d.ticket) : setError(d.error)))
        .catch(() => live && setError("Couldn't load the ticket."));
    fetchTicket();
    // The same record the Service Desk works on: poll so status changes show up here.
    const timer = setInterval(fetchTicket, 5000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [id, refresh]);
  async function reopen(e: React.FormEvent) {
    e.preventDefault();
    const res = await fetch(`/api/portal/tickets/${id}/reopen`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ reason }) });
    const d = await res.json();
    if (!res.ok) return setError(d.error);
    setError(null);
    setReopening(false);
    setReason("");
    setT(d.ticket);
  }
  async function send(e: React.FormEvent) {
    e.preventDefault();
    const res = await fetch(`/api/portal/tickets/${id}/comments`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ body: reply }) });
    const d = await res.json();
    if (!res.ok) return setError(d.error);
    setError(null);
    setReply("");
    setT(d.ticket);
  }
  return (
    <div className="max-w-3xl">
      <BackLink back={back} />
      {error && <p className="mb-3 rounded border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">{error}</p>}
      {t && (
        <div data-testid="portal-ticket">
          <div className="mb-1 flex items-center gap-2">
            <span className="font-mono text-sm text-slate-500">{t.number}</span>
            <StatusBadge status={t.status} />
          </div>
          <h1 className="mb-2 text-lg font-semibold">{t.shortDescription}</h1>
          <p className="mb-1 text-xs text-slate-500">
            {t.category}
            {t.device ? ` · ${t.device}` : ""} · opened {new Date(t.createdAt).toLocaleString()}
            {t.assignedTo ? ` · ${t.assignedTo} is working on this` : " · waiting for a technician"}
          </p>
          <p className="mb-2 whitespace-pre-line rounded border border-slate-200 bg-white p-3 text-sm">{t.description}</p>
          <p className="mb-4 text-xs text-slate-500" data-testid="portal-tracking">{t.status === "RESOLVED" || t.status === "CLOSED" ? "" : t.tracking.label}</p>
          {(t.status === "RESOLVED" || t.status === "CLOSED") && (
            <div className="mb-4 rounded border border-emerald-200 bg-emerald-50 p-3 text-sm" data-testid="portal-resolution">
              <p className="mb-1 flex items-center gap-1.5 font-medium text-emerald-900">
                <CheckCircle2 size={14} /> {t.status === "CLOSED" ? "Resolved and closed" : "Resolved"}
                {t.resolvedAt ? ` · ${new Date(t.resolvedAt).toLocaleString()}` : ""}
              </p>
              {t.resolvedBy && <p className="text-xs text-emerald-800">{t.resolvedBy}{t.fixedBy ? ` · fix performed by ${t.fixedBy}` : ""}</p>}
              {t.resolutionNotes && <p className="mt-2 whitespace-pre-line text-slate-800">{t.resolutionNotes}</p>}
              {t.status === "RESOLVED" && t.autoCloseAt && <p className="mt-2 text-xs text-slate-600">This ticket closes automatically at {new Date(t.autoCloseAt).toLocaleTimeString()} if the fix holds.</p>}
              {t.canReopen && !reopening && (
                <button onClick={() => setReopening(true)} className="mt-2 flex items-center gap-1 rounded border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium hover:bg-slate-50" data-testid="portal-reopen">
                  <RotateCcw size={12} /> It&apos;s still not working
                </button>
              )}
              {reopening && (
                <form onSubmit={reopen} className="mt-2 flex gap-2">
                  <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="What is still wrong?" aria-label="What is still wrong" className="flex-1 rounded border border-slate-300 px-2 py-1 text-sm" />
                  <button disabled={reason.trim().length < 5} className="rounded bg-blue-700 px-3 py-1 text-xs font-medium text-white disabled:opacity-50">Reopen</button>
                </form>
              )}
            </div>
          )}
          <div className="mb-4">
            <TicketActivityTimeline
              streamUrl={`/api/portal/tickets/${id}/stream`}
              audience="employee"
              onTicket={(live) => {
                // Status changes arrive on the stream at once; reload the details (notes, assignee).
                if (seenStatus.current !== null && seenStatus.current !== live.status) setRefresh((n) => n + 1);
                seenStatus.current = live.status;
              }}
            />
          </div>
          <h2 className="mb-2 text-sm font-semibold">Conversation</h2>
          <div className="mb-3 space-y-2">
            {t.comments.length === 0 && <p className="text-sm text-slate-500">No replies yet.</p>}
            {t.comments.map((c) => (
              <div key={c.id} className={`rounded border p-3 text-sm ${c.authorType === "EMPLOYEE" ? "border-slate-200 bg-white" : "border-blue-100 bg-blue-50"}`}>
                <p className="mb-1 text-xs text-slate-500">
                  <span className="font-medium text-slate-700">{c.authorType === "EMPLOYEE" ? "You" : c.authorName}</span> · {new Date(c.createdAt).toLocaleString()}
                </p>
                <p className="whitespace-pre-line">{c.body}</p>
              </div>
            ))}
          </div>
          {t.status !== "CLOSED" ? (
            <form onSubmit={send} className="flex gap-2">
              <textarea value={reply} onChange={(e) => setReply(e.target.value)} rows={2} placeholder={`Reply to the ${org().serviceDeskName}…`} aria-label="Reply" className="flex-1 rounded border border-slate-300 px-3 py-2 text-sm" />
              <button disabled={!reply.trim()} className="flex items-center gap-1 self-end rounded bg-blue-700 px-3 py-2 text-sm font-medium text-white disabled:opacity-50">
                <Send size={13} /> Send
              </button>
            </form>
          ) : (
            <p className="text-sm text-slate-500">This request is closed. Submit a new request if you still need help.</p>
          )}
        </div>
      )}
    </div>
  );
}

function NewRequest({ devices, back, created }: { devices: Overview["devices"]; back: () => void; created: (t: { id: string; number: string }) => void }) {
  const [form, setForm] = useState({ type: "INC", category: "Hardware", urgency: "Medium", deviceId: "", shortDescription: "", description: "" });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [match, setMatch] = useState<{ topic: string | null; message: string } | null>(null);
  const [confirmTopic, setConfirmTopic] = useState(true);
  // Live preview of the supported topic the report sounds like (debounced).
  useEffect(() => {
    if (form.shortDescription.trim().length + form.description.trim().length < 5) return;
    const timer = setTimeout(() => {
      fetch("/api/portal/tickets/classify", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(form) })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => d && setMatch(d))
        .catch(() => undefined);
    }, 400);
    return () => clearTimeout(timer);
  }, [form]);
  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => setForm({ ...form, [k]: e.target.value });
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    // Only an explicit "that's not my problem" (unticked) opts out of automatic matching;
    // submitting before the preview arrives still gets the server's own classification.
    const res = await fetch("/api/portal/tickets", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...form, deviceId: form.deviceId || null, ...(match?.topic && !confirmTopic ? { confirmTopic: false } : {}) }) });
    const d = await res.json();
    setBusy(false);
    if (!res.ok) return setError(d.error);
    created(d.ticket);
  }
  const field = "w-full rounded border border-slate-300 bg-white px-3 py-2 text-sm";
  return (
    <form onSubmit={submit} className="max-w-xl space-y-3" data-testid="portal-new">
      <BackLink back={back} />
      <h1 className="text-lg font-semibold">New request</h1>
      {error && <p className="rounded border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">{error}</p>}
      <div className="grid grid-cols-2 gap-3 text-sm">
        <label>
          What do you need?
          <select value={form.type} onChange={set("type")} className={field}>
            <option value="INC">Something is broken</option>
            <option value="REQ">I need something (access, software…)</option>
          </select>
        </label>
        <label>
          Category
          <select value={form.category} onChange={set("category")} className={field}>
            {CATEGORIES.map((c) => (
              <option key={c}>{c}</option>
            ))}
          </select>
        </label>
        <label>
          How urgent?
          <select value={form.urgency} onChange={set("urgency")} className={field}>
            <option value="Low">Low — when you can</option>
            <option value="Medium">Medium — slowing me down</option>
            <option value="High">High — I can&rsquo;t work</option>
          </select>
        </label>
        <label>
          Device (optional)
          <select value={form.deviceId} onChange={set("deviceId")} className={field}>
            <option value="">Not about a device</option>
            {devices.map((d) => (
              <option key={d.id} value={d.id}>
                {d.hostname}
              </option>
            ))}
          </select>
        </label>
      </div>
      <label className="block text-sm">
        Summary
        <input value={form.shortDescription} onChange={set("shortDescription")} maxLength={160} className={field} />
      </label>
      <label className="block text-sm">
        Details
        <textarea value={form.description} onChange={set("description")} rows={5} className={field} />
      </label>
      {match && (
        <div className="rounded border border-slate-200 bg-slate-50 p-3 text-sm" data-testid="portal-match">
          <p>{match.message}</p>
          {match.topic && (
            <label className="mt-1 flex items-center gap-2 text-xs">
              <input type="checkbox" checked={confirmTopic} onChange={(e) => setConfirmTopic(e.target.checked)} data-testid="portal-confirm-topic" />
              Yes, that describes my problem (untick if it&apos;s something else — a technician will review it)
            </label>
          )}
        </div>
      )}
      <button disabled={busy} className="rounded bg-blue-700 px-4 py-2 text-sm font-medium text-white hover:bg-blue-800 disabled:opacity-50">
        Submit request
      </button>
    </form>
  );
}

function PasswordForm({ onDone }: { onDone: () => void }) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (next !== confirm) return setError("The new passwords don't match.");
    const res = await fetch("/api/portal/password", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ currentPassword: current, newPassword: next }) });
    const d = await res.json();
    if (!res.ok) return setError(d.error);
    setCurrent("");
    setNext("");
    setConfirm("");
    setError(null);
    onDone();
  }
  const field = "w-full rounded border border-slate-300 bg-white px-3 py-2 text-sm";
  return (
    <form onSubmit={submit} className="space-y-3 text-sm" data-testid="portal-password">
      {error && <p className="rounded border border-red-200 bg-red-50 px-3 py-2 text-red-800">{error}</p>}
      <label className="block">
        Current password
        <input type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} className={field} />
      </label>
      <label className="block">
        New password
        <input type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} className={field} />
      </label>
      <label className="block">
        Confirm new password
        <input type="password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} className={field} />
      </label>
      <PasswordRequirements password={next} className="text-xs" />
      <button disabled={!current || !checkPassword(next).ok || next !== confirm} className="rounded bg-blue-700 px-4 py-2 font-medium text-white hover:bg-blue-800 disabled:opacity-50">Change password</button>
    </form>
  );
}
