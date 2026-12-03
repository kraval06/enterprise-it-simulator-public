"use client";

import { useCallback, useEffect, useState } from "react";
import { FolderOpen, HardDrive, Loader2, Plus, Power, RefreshCw, Server, ShieldCheck, ShieldX } from "lucide-react";
import { useToastStore } from "@/store/toastStore";
import { useOperator } from "@/components/desktop/OperatorContext";
import EmployeePicker from "@/components/apps/asset-management/EmployeePicker";

/**
 * File Server Manager: the file servers, their data volume, DNS record and SMB service, and
 * every share's settings, share permissions, NTFS permissions, folder ACLs, sessions and
 * access history. Reads and writes the same records Explorer, net use, Get-SmbShare and the
 * resolution checks use. Settings changes (create, rename, disable, quota) are for
 * administrators; permission, storage and DNS work is help desk work.
 */

interface Volume { capacityGB: number | null; systemUsedGB: number; sharesUsedGB: number; usedGB: number; freeGB: number | null; percentUsed: number | null }
interface ServerRow { id: string; name: string; ipAddress: string; dnsRecordIp: string; status: string; reachable: boolean; smb: { status: string; healthy: boolean; blocker: string | null } | null; volume: Volume; shareCount: number }
interface LogRow { id: string; at: string; user: string; computer: string | null; share?: string; path: string; action: string; result: string; detail: string | null }
interface ServerDetail {
  server: { id: string; name: string; ipAddress: string; dnsRecordIp: string; status: string; services: { name: string; displayName: string; status: string; blocker: string | null }[] };
  volume: Volume;
  shares: { id: string; name: string; uncPath: string; localPath: string | null; description: string; enabled: boolean; quotaMB: number | null; owner: { id: string; displayName: string } | null; usedMB: number }[];
  connections: { user: string; computer: string | null; share: string; lastActivity: string; opens: number }[];
  history: LogRow[];
}
interface Ace { groupId: string; group: string; access: string; type?: string }
interface ShareDetail {
  id: string; key: string | null; name: string; server: string; uncPath: string; localPath: string | null; description: string; enabled: boolean; quotaMB: number | null;
  owner: { id: string; displayName: string; username: string } | null; usedMB: number;
  sharePermissions: Ace[]; ntfsPermissions: Ace[];
  folders: { id: string; parentId: string | null; name: string; inheritPermissions: boolean; permissions: Ace[] }[];
  history: LogRow[];
}
interface EffectiveAccess { level: string; shareLevel: string; ntfsLevel: string; grantedVia: string[]; deniedBy: { group: string; access: string }[] }

const LEVEL: Record<string, string> = { NONE: "No access", READ: "Read", CHANGE: "Change", MODIFY: "Modify", FULL: "Full", FULL_CONTROL: "Full Control" };
const fmt = (iso: string) => new Date(iso).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

async function call(url: string, method: string, body: unknown) {
  const res = await fetch(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? "Request failed");
  return data;
}

export default function FileServerManagerApp() {
  const op = useOperator();
  const admin = op.role === "ADMIN";
  const push = useToastStore((s) => s.push);
  const [servers, setServers] = useState<ServerRow[]>([]);
  const [groups, setGroups] = useState<{ id: string; name: string }[]>([]);
  const [serverName, setServerName] = useState<string | null>(null);
  const [shareId, setShareId] = useState<string | null>(null);
  const [rev, setRev] = useState(0);

  const loadServers = useCallback(async () => {
    const r = await fetch("/api/file-servers");
    const d = await r.json();
    if (r.ok) {
      setServers(d.servers);
      setGroups(d.groups);
      setServerName((cur) => cur ?? d.servers.find((s: ServerRow) => s.shareCount > 0)?.name ?? d.servers[0]?.name ?? null);
    }
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- initial fetch
    loadServers();
  }, [loadServers, rev]);

  const run = useCallback(
    async (fn: () => Promise<unknown>, ok: string) => {
      try {
        await fn();
        push("success", ok);
        setRev((r) => r + 1);
        return true;
      } catch (e) {
        push("error", (e as Error).message);
        return false;
      }
    },
    [push]
  );

  return (
    <div className="flex h-full text-xs text-slate-800">
      <aside className="mrta-scroll w-56 shrink-0 overflow-auto border-r border-slate-200 bg-slate-50">
        <div className="flex items-center gap-1 px-3 py-2 font-semibold text-slate-600">
          File servers
          <button onClick={() => setRev((r) => r + 1)} className="ml-auto rounded p-0.5 hover:bg-slate-200" aria-label="Refresh" title="Refresh">
            <RefreshCw className="h-3 w-3" />
          </button>
        </div>
        {servers.map((s) => {
          const bad = s.status !== "Online" || !s.reachable || (s.smb && !s.smb.healthy);
          return (
            <button key={s.id} onClick={() => { setServerName(s.name); setShareId(null); }} className={`flex w-full items-start gap-2 px-3 py-2 text-left hover:bg-sky-50 ${serverName === s.name && !shareId ? "bg-sky-100" : ""}`}>
              <Server className={`mt-0.5 h-4 w-4 ${bad ? "text-red-500" : "text-emerald-600"}`} />
              <span>
                <span className="block font-medium">{s.name}</span>
                <span className="text-slate-500">
                  {s.status}
                  {s.smb && !s.smb.healthy ? " · SMB stopped" : ""} · {s.shareCount} share{s.shareCount === 1 ? "" : "s"}
                  {s.volume.freeGB != null ? ` · ${s.volume.freeGB.toFixed(1)} GB free` : ""}
                </span>
              </span>
            </button>
          );
        })}
      </aside>
      <main className="mrta-scroll min-w-0 flex-1 overflow-auto bg-white p-3">
        {shareId ? (
          <ShareView key={`${shareId}:${rev}`} shareId={shareId} admin={admin} groups={groups} run={run} onBack={() => setShareId(null)} />
        ) : serverName ? (
          <ServerView key={`${serverName}:${rev}`} name={serverName} admin={admin} run={run} onShare={setShareId} />
        ) : (
          <p className="text-slate-500">No file servers.</p>
        )}
      </main>
    </div>
  );
}

type Run = (fn: () => Promise<unknown>, ok: string) => Promise<boolean>;

function VolumeBar({ v }: { v: Volume }) {
  if (v.capacityGB == null) return <p className="text-slate-500">No capacity information.</p>;
  const sys = (v.systemUsedGB / v.capacityGB) * 100;
  const data = (v.sharesUsedGB / v.capacityGB) * 100;
  const pct = v.percentUsed ?? 0;
  return (
    <div>
      <div className="flex h-4 overflow-hidden rounded bg-slate-200" role="img" aria-label={`${pct.toFixed(1)}% used`}>
        <div className="bg-slate-500" style={{ width: `${Math.min(100, sys)}%` }} title="System, shadow copies and logs" />
        <div className={pct >= 95 ? "bg-red-500" : pct >= 85 ? "bg-amber-400" : "bg-sky-500"} style={{ width: `${Math.min(100 - sys, data)}%` }} title="Share data" />
      </div>
      <p className="mt-1 text-slate-600">
        D: {v.usedGB.toFixed(1)} GB of {v.capacityGB} GB used ({pct.toFixed(1)}%) · {v.freeGB?.toFixed(2)} GB free · share data {v.sharesUsedGB.toFixed(2)} GB, other {v.systemUsedGB.toFixed(1)} GB
      </p>
    </div>
  );
}

function ServerView({ name, admin, run, onShare }: { name: string; admin: boolean; run: Run; onShare: (id: string) => void }) {
  const [d, setD] = useState<ServerDetail | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [ip, setIp] = useState("");
  const [cap, setCap] = useState("");
  const [creating, setCreating] = useState(false);
  useEffect(() => {
    fetch(`/api/file-servers/${encodeURIComponent(name)}`)
      .then(async (r) => {
        const data = await r.json();
        if (!r.ok) throw new Error(data.error);
        setD(data);
        setIp(data.server.dnsRecordIp);
        setCap(String(data.volume.capacityGB ?? ""));
      })
      .catch((e) => setErr((e as Error).message));
  }, [name]);
  if (err) return <p className="text-red-600">{err}</p>;
  if (!d) return <Loader2 className="h-4 w-4 animate-spin text-slate-400" />;
  const s = d.server;
  const post = (body: unknown) => call(`/api/file-servers/${encodeURIComponent(name)}`, "POST", body);
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Server className="h-5 w-5 text-slate-600" />
        <h2 className="text-base font-semibold">{s.name}</h2>
        <span className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${s.status === "Online" ? "bg-emerald-100 text-emerald-800" : s.status === "Offline" ? "bg-red-100 text-red-800" : "bg-amber-100 text-amber-800"}`}>{s.status}</span>
        <span className="text-slate-500">{s.ipAddress}</span>
        {s.status === "Offline" && (
          <button onClick={() => run(() => post({ action: "power-on" }), `${s.name} powered on.`)} className="ml-auto flex items-center gap-1 rounded bg-emerald-600 px-2 py-1 text-white">
            <Power className="h-3 w-3" /> Power on (out-of-band)
          </button>
        )}
      </div>
      <section className="grid gap-3 md:grid-cols-2">
        <div className="rounded border border-slate-200 p-2">
          <p className="mb-1 font-semibold">Services</p>
          <ul>
            {s.services.map((x) => (
              <li key={x.name} className="flex gap-2">
                <span className={x.status === "Running" ? "text-emerald-700" : "text-red-700"}>●</span> {x.displayName} <span className="text-slate-500">({x.name}) {x.status}</span>
                {x.blocker && <span className="text-red-600">— {x.blocker}</span>}
              </li>
            ))}
          </ul>
          <p className="mt-1 text-slate-500">Start or stop services in Network Administration › Services and Maintenance.</p>
        </div>
        <div className="rounded border border-slate-200 p-2">
          <p className="mb-1 font-semibold">DNS A record</p>
          <div className="flex items-center gap-1">
            {s.name} →
            <input value={ip} onChange={(e) => setIp(e.target.value)} className="w-28 rounded border border-slate-300 px-1.5 py-0.5" aria-label="A record address" />
            <button onClick={() => run(() => post({ action: "dns", ip }), `A record for ${s.name} set to ${ip}.`)} className="rounded border border-slate-300 px-2 py-0.5 hover:bg-slate-100">
              Save
            </button>
          </div>
          {s.dnsRecordIp !== s.ipAddress && <p className="mt-1 text-red-600">The record points to {s.dnsRecordIp}; the server is at {s.ipAddress}.</p>}
        </div>
      </section>
      <section className="rounded border border-slate-200 p-2">
        <p className="mb-1 flex items-center gap-1 font-semibold">
          <HardDrive className="h-3.5 w-3.5" /> Data volume
        </p>
        <VolumeBar v={d.volume} />
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <button onClick={() => run(() => post({ action: "cleanup" }), "Old shadow copies and logs removed from D:.")} className="rounded border border-slate-300 px-2 py-0.5 hover:bg-slate-100">
            Clean up D: (shadow copies, logs)
          </button>
          <span className="text-slate-400">|</span>
          Capacity
          <input value={cap} onChange={(e) => setCap(e.target.value)} inputMode="numeric" className="w-20 rounded border border-slate-300 px-1.5 py-0.5" aria-label="Capacity in GB" /> GB
          <button onClick={() => run(() => post({ action: "capacity", capacityGB: Number(cap) }), `D: resized to ${cap} GB.`)} className="rounded border border-slate-300 px-2 py-0.5 hover:bg-slate-100">
            Extend volume
          </button>
        </div>
      </section>
      <section className="rounded border border-slate-200">
        <div className="flex items-center border-b border-slate-200 px-2 py-1.5">
          <p className="font-semibold">Shares</p>
          {admin && (
            <button onClick={() => setCreating((c) => !c)} className="ml-auto flex items-center gap-1 rounded border border-slate-300 px-2 py-0.5 hover:bg-slate-100">
              <Plus className="h-3 w-3" /> New share
            </button>
          )}
        </div>
        {creating && <CreateShare server={s.name} run={run} onDone={() => setCreating(false)} />}
        <table className="w-full">
          <thead className="bg-slate-50 text-left text-slate-600">
            <tr>
              <th className="px-2 py-1 font-medium">Share</th>
              <th className="px-2 py-1 font-medium">Path</th>
              <th className="px-2 py-1 font-medium">Owner</th>
              <th className="px-2 py-1 font-medium">Used</th>
              <th className="px-2 py-1 font-medium">State</th>
            </tr>
          </thead>
          <tbody>
            {d.shares.map((x) => (
              <tr key={x.id} onClick={() => onShare(x.id)} className="cursor-pointer border-t border-slate-100 hover:bg-sky-50">
                <td className="px-2 py-1 font-medium text-sky-700">
                  <FolderOpen className="mr-1 inline h-3.5 w-3.5 text-amber-500" />
                  {x.name}
                </td>
                <td className="px-2 py-1 text-slate-600">{x.uncPath}</td>
                <td className="px-2 py-1">{x.owner?.displayName ?? <span className="text-slate-400">none (admin review)</span>}</td>
                <td className="px-2 py-1">
                  {x.usedMB} MB{x.quotaMB ? ` / ${x.quotaMB} MB` : ""}
                </td>
                <td className="px-2 py-1">{x.enabled ? "Shared" : <span className="text-red-600">Disabled</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      <section className="rounded border border-slate-200">
        <p className="border-b border-slate-200 px-2 py-1.5 font-semibold">Open sessions (activity in the last 15 minutes, from online computers)</p>
        <table className="w-full">
          <tbody>
            {d.connections.map((c) => (
              <tr key={`${c.user}${c.computer}${c.share}`} className="border-t border-slate-100">
                <td className="px-2 py-1">{c.user}</td>
                <td className="px-2 py-1">{c.computer ?? "—"}</td>
                <td className="px-2 py-1">{c.share}</td>
                <td className="px-2 py-1 text-slate-500">{c.opens} operation(s), last {fmt(c.lastActivity)}</td>
              </tr>
            ))}
            {!d.connections.length && (
              <tr>
                <td className="px-2 py-2 text-slate-500">No open sessions.</td>
              </tr>
            )}
          </tbody>
        </table>
      </section>
      <History rows={d.history} showShare />
    </div>
  );
}

function History({ rows, showShare }: { rows: LogRow[]; showShare?: boolean }) {
  return (
    <section className="rounded border border-slate-200">
      <p className="border-b border-slate-200 px-2 py-1.5 font-semibold">Access history (kept 30 days)</p>
      <div className="max-h-64 overflow-auto">
        <table className="w-full">
          <tbody>
            {rows.map((h) => (
              <tr key={h.id} className="border-t border-slate-100">
                <td className="whitespace-nowrap px-2 py-1 text-slate-500">{fmt(h.at)}</td>
                <td className="px-2 py-1">{h.user}</td>
                <td className="px-2 py-1 text-slate-500">{h.computer ?? "—"}</td>
                {showShare && <td className="px-2 py-1">{h.share}</td>}
                <td className="px-2 py-1">{h.action}</td>
                <td className="max-w-[16rem] truncate px-2 py-1 text-slate-600" title={h.path}>{h.path}</td>
                <td className={`px-2 py-1 font-medium ${h.result === "ALLOWED" ? "text-emerald-700" : "text-red-700"}`} title={h.detail ?? undefined}>
                  {h.result === "ALLOWED" ? "Allowed" : h.result.replaceAll("_", " ").toLowerCase()}
                </td>
              </tr>
            ))}
            {!rows.length && (
              <tr>
                <td className="px-2 py-2 text-slate-500">No access recorded yet.</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function CreateShare({ server, run, onDone }: { server: string; run: Run; onDone: () => void }) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [quota, setQuota] = useState("");
  const [owner, setOwner] = useState<{ id: string; name: string } | null>(null);
  return (
    <div className="space-y-1 border-b border-slate-200 bg-sky-50 p-2">
      <p className="text-slate-600">Creates \\{server}\&lt;name&gt; with FS-&lt;name&gt;-Read and FS-&lt;name&gt;-Modify groups (existing groups with those names are reused), plus IT-SystemAdmins Full Control.</p>
      <div className="flex flex-wrap items-center gap-2">
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Share name" className="w-36 rounded border border-slate-300 px-1.5 py-0.5" aria-label="Share name" />
        <input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Description" className="w-56 rounded border border-slate-300 px-1.5 py-0.5" aria-label="Description" />
        <input value={quota} onChange={(e) => setQuota(e.target.value)} placeholder="Quota MB (optional)" inputMode="numeric" className="w-32 rounded border border-slate-300 px-1.5 py-0.5" aria-label="Quota in MB" />
      </div>
      <div className="flex items-center gap-2">
        <span>Owner (approves access requests):</span> {owner ? <b>{owner.name}</b> : <span className="w-64"><EmployeePicker onSelect={(id, n) => setOwner({ id, name: n })} placeholder="Search an employee…" /></span>}
      </div>
      <button onClick={() => run(() => call("/api/file-shares", "POST", { server, name, description, quotaMB: quota, ownerEmployeeId: owner?.id ?? null }), `Share ${name} created.`).then((ok) => ok && onDone())} className="rounded bg-sky-600 px-3 py-1 text-white">
        Create share
      </button>
    </div>
  );
}

function AclTable({ title, rows, levels, groups, onSet, deny, note }: { title: string; rows: Ace[]; levels: string[]; groups: { id: string; name: string }[]; onSet: (groupId: string, access: string | null, type: "ALLOW" | "DENY") => void; deny?: boolean; note?: string }) {
  const [g, setG] = useState("");
  const [lvl, setLvl] = useState(levels[0]);
  const [type, setType] = useState<"ALLOW" | "DENY">("ALLOW");
  return (
    <div className="rounded border border-slate-200">
      <p className="border-b border-slate-200 px-2 py-1.5 font-semibold">{title}</p>
      {note && <p className="px-2 pt-1 text-slate-500">{note}</p>}
      <table className="w-full">
        <tbody>
          {rows.map((r) => (
            <tr key={`${r.groupId}:${r.type ?? ""}`} className="border-t border-slate-100">
              <td className="px-2 py-1">{r.group}</td>
              <td className={`px-2 py-1 ${r.type === "DENY" ? "font-semibold text-red-700" : ""}`}>
                {r.type === "DENY" ? "Deny " : ""}
                <select value={r.access} onChange={(e) => onSet(r.groupId, e.target.value, (r.type as "ALLOW" | "DENY") ?? "ALLOW")} className="rounded border border-slate-300 px-1 py-0.5" aria-label={`Access for ${r.group}`}>
                  {levels.map((l) => (
                    <option key={l} value={l}>{LEVEL[l]}</option>
                  ))}
                </select>
              </td>
              <td className="px-2 py-1 text-right">
                <button onClick={() => onSet(r.groupId, null, (r.type as "ALLOW" | "DENY") ?? "ALLOW")} className="text-red-600 hover:underline">
                  Remove
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="flex flex-wrap items-center gap-1 border-t border-slate-100 p-2">
        <select value={g} onChange={(e) => setG(e.target.value)} className="max-w-[12rem] rounded border border-slate-300 px-1 py-0.5" aria-label="Group">
          <option value="">Add a group…</option>
          {groups.map((x) => (
            <option key={x.id} value={x.id}>{x.name}</option>
          ))}
        </select>
        {deny && (
          <select value={type} onChange={(e) => setType(e.target.value as "ALLOW" | "DENY")} className="rounded border border-slate-300 px-1 py-0.5" aria-label="Allow or deny">
            <option value="ALLOW">Allow</option>
            <option value="DENY">Deny</option>
          </select>
        )}
        <select value={lvl} onChange={(e) => setLvl(e.target.value)} className="rounded border border-slate-300 px-1 py-0.5" aria-label="Level">
          {levels.map((l) => (
            <option key={l} value={l}>{LEVEL[l]}</option>
          ))}
        </select>
        <button disabled={!g} onClick={() => onSet(g, lvl, type)} className="rounded border border-slate-300 px-2 py-0.5 hover:bg-slate-100 disabled:opacity-40">
          Add
        </button>
      </div>
    </div>
  );
}

function ShareView({ shareId, admin, groups, run, onBack }: { shareId: string; admin: boolean; groups: { id: string; name: string }[]; run: Run; onBack: () => void }) {
  const [d, setD] = useState<ShareDetail | null>(null);
  const [rename, setRename] = useState("");
  const [desc, setDesc] = useState("");
  const [quota, setQuota] = useState("");
  const [who, setWho] = useState<{ id: string; name: string } | null>(null);
  const [eff, setEff] = useState<EffectiveAccess | null>(null);
  const [folderId, setFolderId] = useState<string | null>(null);
  useEffect(() => {
    fetch(`/api/file-shares/${shareId}`)
      .then((r) => r.json())
      .then((x: ShareDetail) => {
        setD(x);
        setRename(x.name);
        setDesc(x.description);
        setQuota(x.quotaMB?.toString() ?? "");
      });
  }, [shareId]);
  useEffect(() => {
    if (!who) return;
    let live = true;
    fetch(`/api/file-shares/${shareId}/effective-access?employeeId=${encodeURIComponent(who.id)}`)
      .then((r) => r.json())
      .then((x) => live && setEff(x.access ?? null));
    return () => {
      live = false;
    };
  }, [who, shareId, d]);
  if (!d) return <Loader2 className="h-4 w-4 animate-spin text-slate-400" />;
  const patch = (body: Record<string, unknown>) => call(`/api/file-shares/${shareId}`, "PATCH", body).then((x: ShareDetail) => setD(x));
  const folder = d.folders.find((f) => f.id === folderId) ?? null;
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <button onClick={onBack} className="text-sky-700 hover:underline">
          ← {d.server}
        </button>
        <h2 className="text-base font-semibold">{d.uncPath}</h2>
        {!d.enabled && <span className="rounded bg-red-100 px-1.5 py-0.5 text-[10px] font-semibold text-red-800">DISABLED</span>}
        <span className="text-slate-500">
          {d.localPath ?? ""} · {d.usedMB} MB used{d.quotaMB ? ` of ${d.quotaMB} MB quota` : ""} · owner {d.owner ? `${d.owner.displayName} (${d.owner.username})` : "none — access requests go to administrative review"}
        </span>
      </div>
      <section className="rounded border border-slate-200 p-2">
        <p className="mb-1 font-semibold">Settings {admin ? "" : <span className="font-normal text-slate-500">(administrators only)</span>}</p>
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-1">
            Name
            <input value={rename} onChange={(e) => setRename(e.target.value)} disabled={!admin} className="w-32 rounded border border-slate-300 px-1.5 py-0.5 disabled:bg-slate-100" />
          </label>
          {admin && rename !== d.name && (
            <button onClick={() => run(() => patch({ action: "rename", name: rename }), `Renamed to ${rename}. Drive maps that use the old path are not changed.`)} className="rounded border border-amber-400 bg-amber-50 px-2 py-0.5">
              Rename
            </button>
          )}
          <label className="flex items-center gap-1">
            Description
            <input value={desc} onChange={(e) => setDesc(e.target.value)} disabled={!admin} className="w-56 rounded border border-slate-300 px-1.5 py-0.5 disabled:bg-slate-100" />
          </label>
          <label className="flex items-center gap-1">
            Quota MB
            <input value={quota} onChange={(e) => setQuota(e.target.value)} disabled={!admin} inputMode="numeric" className="w-20 rounded border border-slate-300 px-1.5 py-0.5 disabled:bg-slate-100" />
          </label>
          {admin && (
            <button onClick={() => run(() => patch({ action: "update", description: desc, quotaMB: quota }), "Share settings saved.")} className="rounded border border-slate-300 px-2 py-0.5 hover:bg-slate-100">
              Save
            </button>
          )}
          {admin && (
            <button onClick={() => run(() => patch({ action: "update", enabled: !d.enabled }), d.enabled ? "Share disabled: it no longer accepts connections." : "Share enabled.")} className={`rounded px-2 py-0.5 ${d.enabled ? "border border-red-300 text-red-700" : "bg-emerald-600 text-white"}`}>
              {d.enabled ? "Stop sharing" : "Share again"}
            </button>
          )}
        </div>
        {admin && (
          <div className="mt-1 flex items-center gap-2">
            Owner / approver:
            <span className="w-64">
              <EmployeePicker onSelect={(id, n) => run(() => patch({ action: "update", ownerEmployeeId: id }), `${n} now approves access to ${d.name}.`)} placeholder="Change owner…" />
            </span>
            {d.owner && (
              <button onClick={() => run(() => patch({ action: "update", ownerEmployeeId: null }), "Owner removed; requests go to administrative review.")} className="text-red-600 hover:underline">
                Remove owner
              </button>
            )}
          </div>
        )}
      </section>
      <div className="grid gap-3 md:grid-cols-2">
        <AclTable title="Share permissions (SMB)" note="Over the network the lower of share and NTFS permission applies." rows={d.sharePermissions} levels={["READ", "CHANGE", "FULL"]} groups={groups} onSet={(groupId, access) => run(() => patch({ action: "share-permission", groupId, access }), "Share permission updated.")} />
        <AclTable title="NTFS permissions (folder root)" rows={d.ntfsPermissions} levels={["READ", "MODIFY", "FULL_CONTROL"]} groups={groups} deny onSet={(groupId, access, type) => run(() => patch({ action: "ntfs-permission", groupId, access, type }), "NTFS permission updated.")} />
      </div>
      <section className="rounded border border-slate-200 p-2">
        <p className="mb-1 font-semibold">Effective access</p>
        <div className="flex flex-wrap items-center gap-2">
          <span className="w-64">
            <EmployeePicker onSelect={(id, n) => setWho({ id, name: n })} placeholder="Check an employee…" />
          </span>
          {who && eff && (
            <span className={`flex items-center gap-1 rounded px-2 py-1 ${eff.level === "NONE" ? "bg-red-50 text-red-800" : "bg-emerald-50 text-emerald-800"}`}>
              {eff.level === "NONE" ? <ShieldX className="h-3.5 w-3.5" /> : <ShieldCheck className="h-3.5 w-3.5" />}
              {who.name}: <b>{LEVEL[eff.level]}</b> (share {LEVEL[eff.shareLevel] ?? eff.shareLevel}, NTFS {LEVEL[eff.ntfsLevel] ?? eff.ntfsLevel})
              {eff.grantedVia.length > 0 && ` via ${eff.grantedVia.join(", ")}`}
              {eff.deniedBy.length > 0 && ` · denied by ${eff.deniedBy.map((x) => x.group).join(", ")}`}
            </span>
          )}
        </div>
      </section>
      <section className="rounded border border-slate-200">
        <p className="border-b border-slate-200 px-2 py-1.5 font-semibold">Folders</p>
        <div className="flex">
          <ul className="max-h-60 w-56 shrink-0 overflow-auto border-r border-slate-100">
            {d.folders.map((f) => (
              <li key={f.id}>
                <button onClick={() => setFolderId(f.id)} className={`flex w-full items-center gap-1 px-2 py-1 text-left hover:bg-sky-50 ${folderId === f.id ? "bg-sky-100" : ""}`} style={{ paddingLeft: f.parentId ? 20 : 8 }}>
                  <FolderOpen className="h-3.5 w-3.5 text-amber-500" /> {f.name}
                  {!f.inheritPermissions && <span className="ml-auto text-[10px] text-amber-700">explicit</span>}
                </button>
              </li>
            ))}
            {!d.folders.length && <li className="px-2 py-2 text-slate-500">No folders.</li>}
          </ul>
          <div className="min-w-0 flex-1 p-2">
            {folder ? (
              <div className="space-y-2">
                <div className="flex items-center gap-2">
                  <b>{folder.name}</b>
                  <span>Inheritance: {folder.inheritPermissions ? "enabled" : "disabled"}</span>
                  <button onClick={() => run(() => patch({ action: "inheritance", itemId: folder.id, inherit: !folder.inheritPermissions }), folder.inheritPermissions ? "Inheritance disabled; inherited entries were copied as explicit entries." : "Inheritance re-enabled.")} className="rounded border border-slate-300 px-2 py-0.5 hover:bg-slate-100">
                    {folder.inheritPermissions ? "Disable inheritance" : "Enable inheritance"}
                  </button>
                </div>
                <AclTable title="Explicit entries on this folder" rows={folder.permissions} levels={["READ", "MODIFY", "FULL_CONTROL"]} groups={groups} deny onSet={(groupId, access, type) => run(() => patch({ action: "folder-permission", itemId: folder.id, groupId, access, type }), "Folder permission updated.")} />
              </div>
            ) : (
              <p className="text-slate-500">Select a folder to see its permissions.</p>
            )}
          </div>
        </div>
      </section>
      <History rows={d.history} />
    </div>
  );
}
