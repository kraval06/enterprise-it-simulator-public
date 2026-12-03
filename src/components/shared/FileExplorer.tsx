"use client";

import { useCallback, useEffect, useState } from "react";
import { ArrowLeft, ArrowUp, Copy, File, FilePlus, Folder, FolderPlus, HardDrive, Loader2, Network, Pencil, RefreshCw, Scissors, Server, Trash2, Unplug, X } from "lucide-react";

/**
 * File Explorer, as the Windows user signed in to the computer (never the technician's
 * login). Used by Remote Desktop (`/api/devices/<id>/files`, technician view with map /
 * disconnect / gpupdate and the real cause behind errors) and by the employee portal's
 * My Files (`/api/portal/files`). Every listing, open and change goes through the file
 * server service, so access is the same share ∩ NTFS evaluation the checks use.
 */

interface Drive { letter: string; uncPath: string; source: "GPO" | "USER"; gpo: string | null; persistent: boolean; credentialUser?: string | null; status: "OK" | "DISCONNECTED" | "UNAVAILABLE"; error: string | null; detail?: string | null; shareName: string | null; accessLabel: string }
interface PcView { computer: string | null; user: { displayName: string; username: string }; online: boolean; drives: Drive[]; network: { server: string; shares: { name: string; uncPath: string; description: string }[] }[] }
interface Entry { id: string; name: string; isFolder: boolean; sizeBytes: number; modifiedAt: string; modifiedBy: string }
interface Listing { path: string; share: { id: string; name: string; server: string }; access: string; accessLabel: string; entries: Entry[] }
interface WinError { error: string; detail?: string; winCode?: number }
type Location = { kind: "pc" } | { kind: "network" } | { kind: "folder"; path: string };

const size = (b: number) => (b < 1024 ? `${b} B` : b < 1048576 ? `${Math.round(b / 1024)} KB` : `${(b / 1048576).toFixed(1)} MB`);
const join = (path: string, name: string) => `${path.replace(/\\+$/, "")}\\${name}`;
const parent = (path: string) => {
  const p = path.replace(/\\+$/, "");
  if (/^[A-Za-z]:$/.test(p)) return null;
  const parts = p.split("\\");
  if (p.startsWith("\\\\") && parts.length <= 4) return null; // \\server\share
  return parts.slice(0, -1).join("\\") || null;
};

export default function FileExplorer({ base, technician }: { base: string; technician: boolean }) {
  const [pc, setPc] = useState<PcView | null>(null);
  const [loc, setLoc] = useState<Location>({ kind: "pc" });
  const [history, setHistory] = useState<Location[]>([]);
  const [listing, setListing] = useState<Listing | null>(null);
  const [error, setError] = useState<WinError | null>(null);
  const [busy, setBusy] = useState(false);
  const [address, setAddress] = useState("This PC");
  const [selected, setSelected] = useState<string | null>(null);
  const [clip, setClip] = useState<{ path: string; op: "copy" | "move" } | null>(null);
  const [file, setFile] = useState<{ path: string; content: string; binary: boolean; readOnly: boolean } | null>(null);
  const [mapping, setMapping] = useState(false);

  const loadPc = useCallback(async () => {
    const r = await fetch(base);
    const d = await r.json().catch(() => ({}));
    if (r.ok) setPc(d);
    else setError(d);
  }, [base]);

  const show = useCallback(
    async (l: Location) => {
      setError(null);
      setSelected(null);
      if (l.kind === "pc") {
        setAddress("This PC");
        setListing(null);
        await loadPc();
        return;
      }
      if (l.kind === "network") {
        setAddress("Network");
        setListing(null);
        return;
      }
      setAddress(l.path);
      setBusy(true);
      const r = await fetch(`${base}?path=${encodeURIComponent(l.path)}`);
      const d = await r.json().catch(() => ({ error: "The network path was not found." }));
      setBusy(false);
      if (r.ok) setListing(d.listing);
      else {
        setListing(null);
        setError(d);
      }
      // Opening a drive can reconnect it, which changes This PC.
      loadPc();
    },
    [base, loadPc]
  );

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- first load of This PC
    loadPc();
  }, [loadPc]);

  const go = (l: Location) => {
    setHistory((h) => [...h, loc]);
    setLoc(l);
    show(l);
  };
  const back = () => {
    const prev = history[history.length - 1];
    if (!prev) return;
    setHistory((h) => h.slice(0, -1));
    setLoc(prev);
    show(prev);
  };
  const refresh = () => show(loc);

  async function act(body: Record<string, unknown>) {
    setBusy(true);
    const r = await fetch(base, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const d = await r.json().catch(() => ({}));
    setBusy(false);
    if (!r.ok) {
      setError(d);
      return null;
    }
    setError(null);
    return d;
  }

  async function openFile(path: string) {
    const r = await fetch(`${base}?file=${encodeURIComponent(path)}`);
    const d = await r.json().catch(() => ({}));
    if (!r.ok) return setError(d);
    setFile({ path, content: d.file.content ?? "", binary: d.file.binary, readOnly: listing?.access === "READ" });
  }

  const folderPath = loc.kind === "folder" ? loc.path : null;
  const canWrite = !!listing && listing.access !== "READ" && listing.access !== "NONE";
  const sel = listing?.entries.find((e) => e.id === selected) ?? null;

  return (
    <div data-testid="file-explorer" className="relative flex h-full min-h-[420px] flex-col text-xs text-slate-800">
      <div className="flex items-center gap-1 border-b border-slate-200 bg-slate-50 px-2 py-1.5">
        <button onClick={back} disabled={!history.length} className="rounded p-1 hover:bg-slate-200 disabled:opacity-30" aria-label="Back">
          <ArrowLeft className="h-3.5 w-3.5" />
        </button>
        <button onClick={() => folderPath && (parent(folderPath) ? go({ kind: "folder", path: parent(folderPath)! }) : go({ kind: "pc" }))} disabled={!folderPath} className="rounded p-1 hover:bg-slate-200 disabled:opacity-30" aria-label="Up">
          <ArrowUp className="h-3.5 w-3.5" />
        </button>
        <button onClick={refresh} className="rounded p-1 hover:bg-slate-200" aria-label="Refresh">
          <RefreshCw className="h-3.5 w-3.5" />
        </button>
        <form
          className="flex-1"
          onSubmit={(e) => {
            e.preventDefault();
            const a = address.trim();
            if (!a || /^this pc$/i.test(a)) go({ kind: "pc" });
            else if (/^network$/i.test(a)) go({ kind: "network" });
            else go({ kind: "folder", path: a });
          }}
        >
          <input value={address} onChange={(e) => setAddress(e.target.value)} className="w-full rounded border border-slate-300 bg-white px-2 py-1 font-mono" aria-label="Address" />
        </form>
        {busy && <Loader2 className="h-3.5 w-3.5 animate-spin text-slate-400" />}
      </div>
      <div className="flex min-h-0 flex-1">
        <nav className="w-40 shrink-0 border-r border-slate-200 bg-white py-1">
          <button onClick={() => go({ kind: "pc" })} className={`flex w-full items-center gap-1.5 px-2 py-1 text-left hover:bg-sky-50 ${loc.kind === "pc" ? "bg-sky-100" : ""}`}>
            <HardDrive className="h-3.5 w-3.5 text-sky-700" /> This PC
          </button>
          {pc?.drives.map((d) => (
            <button key={d.letter} onClick={() => go({ kind: "folder", path: `${d.letter}\\` })} className={`flex w-full items-center gap-1.5 py-1 pl-5 pr-2 text-left hover:bg-sky-50 ${folderPath?.toUpperCase().startsWith(d.letter) ? "bg-sky-100" : ""}`}>
              <DriveIcon d={d} /> <span className="truncate">{d.shareName ?? d.uncPath.split("\\").pop()} ({d.letter})</span>
            </button>
          ))}
          <button onClick={() => go({ kind: "network" })} className={`flex w-full items-center gap-1.5 px-2 py-1 text-left hover:bg-sky-50 ${loc.kind === "network" ? "bg-sky-100" : ""}`}>
            <Network className="h-3.5 w-3.5 text-sky-700" /> Network
          </button>
        </nav>
        <main className="mrta-scroll min-w-0 flex-1 overflow-auto bg-white p-2">
          {pc && (
            <p className="mb-2 text-slate-500">
              Signed in as {pc.user.displayName} ({pc.user.username}){pc.computer ? ` on ${pc.computer}` : ""}
              {!pc.online && <span className="ml-1 font-medium text-red-600">· not connected to the network</span>}
            </p>
          )}
          {error && (
            <div role="alert" className="mb-2 flex items-start gap-2 rounded border border-red-200 bg-red-50 p-2 text-red-800">
              <X className="mt-0.5 h-4 w-4 shrink-0" />
              <div className="flex-1">
                <p className="font-medium">{error.error}</p>
                {technician && error.detail && <p className="mt-0.5 text-red-700">{error.detail}</p>}
                {error.winCode != null && <p className="text-red-500">Error code: 0x{error.winCode.toString(16).padStart(8, "0").toUpperCase()}</p>}
              </div>
              <button onClick={() => setError(null)} className="text-red-500 hover:underline">
                Close
              </button>
            </div>
          )}
          {loc.kind === "pc" && pc && <ThisPc pc={pc} technician={technician} open={(l) => go({ kind: "folder", path: `${l}\\` })} act={act} reload={loadPc} mapping={mapping} setMapping={setMapping} />}
          {loc.kind === "network" && pc && (
            <div className="space-y-3">
              {pc.network.map((s) => (
                <div key={s.server}>
                  <p className="mb-1 flex items-center gap-1 font-medium">
                    <Server className="h-3.5 w-3.5" /> {s.server}
                  </p>
                  <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
                    {s.shares.map((x) => (
                      <button key={x.uncPath} onDoubleClick={() => go({ kind: "folder", path: x.uncPath })} onClick={() => go({ kind: "folder", path: x.uncPath })} data-share={x.name} className="flex items-center gap-2 rounded border border-slate-200 px-2 py-1.5 text-left hover:bg-sky-50">
                        <Folder className="h-4 w-4 text-amber-500" />
                        <span>
                          {x.name}
                          <span className="block text-[10px] text-slate-400">{x.description}</span>
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
          {loc.kind === "folder" && listing && (
            <div data-testid="explorer-share">
              <div className="mb-1 flex flex-wrap items-center gap-1">
                <span className="mr-2 text-slate-500">
                  {listing.share.server}\{listing.share.name} · your access: <b>{listing.accessLabel}</b>
                </span>
                <ToolButton disabled={!canWrite} onClick={async () => { const n = prompt("New folder name", "New folder"); if (n && (await act({ op: "create", folder: listing.path, name: n, isFolder: true }))) refresh(); }} icon={<FolderPlus className="h-3.5 w-3.5" />} label="New folder" />
                <ToolButton disabled={!canWrite} onClick={async () => { const n = prompt("New file name", "New Text Document.txt"); if (n && (await act({ op: "create", folder: listing.path, name: n, isFolder: false, content: "" }))) refresh(); }} icon={<FilePlus className="h-3.5 w-3.5" />} label="New file" />
                <ToolButton disabled={!sel || !canWrite} onClick={async () => { const n = sel && prompt("Rename to", sel.name); if (sel && n && n !== sel.name && (await act({ op: "rename", path: join(listing.path, sel.name), name: n }))) refresh(); }} icon={<Pencil className="h-3.5 w-3.5" />} label="Rename" />
                <ToolButton disabled={!sel} onClick={() => sel && setClip({ path: join(listing.path, sel.name), op: "copy" })} icon={<Copy className="h-3.5 w-3.5" />} label="Copy" />
                <ToolButton disabled={!sel || !canWrite} onClick={() => sel && setClip({ path: join(listing.path, sel.name), op: "move" })} icon={<Scissors className="h-3.5 w-3.5" />} label="Cut" />
                <ToolButton disabled={!clip} onClick={async () => { if (clip && (await act({ op: clip.op, path: clip.path, destination: listing.path }))) { if (clip.op === "move") setClip(null); refresh(); } }} icon={<Copy className="h-3.5 w-3.5" />} label={clip ? `Paste (${clip.op === "move" ? "move" : "copy"})` : "Paste"} />
                <ToolButton disabled={!sel || !canWrite} onClick={async () => { if (sel && confirm(`Delete ${sel.name}?${sel.isFolder ? " Everything in it is deleted too." : ""}`) && (await act({ op: "delete", path: join(listing.path, sel.name) }))) refresh(); }} icon={<Trash2 className="h-3.5 w-3.5" />} label="Delete" />
              </div>
              <table className="w-full">
                <thead className="text-left text-slate-500">
                  <tr>
                    <th className="px-2 py-1 font-medium">Name</th>
                    <th className="px-2 py-1 font-medium">Date modified</th>
                    <th className="px-2 py-1 font-medium">Modified by</th>
                    <th className="px-2 py-1 text-right font-medium">Size</th>
                  </tr>
                </thead>
                <tbody>
                  {listing.entries.map((e) => (
                    <tr key={e.id} onClick={() => setSelected(e.id)} onDoubleClick={() => (e.isFolder ? go({ kind: "folder", path: join(listing.path, e.name) }) : openFile(join(listing.path, e.name)))} className={`cursor-default ${selected === e.id ? "bg-sky-100" : "hover:bg-slate-50"}`}>
                      <td className="flex items-center gap-1.5 px-2 py-1">{e.isFolder ? <Folder className="h-3.5 w-3.5 text-amber-500" /> : <File className="h-3.5 w-3.5 text-slate-500" />} {e.name}</td>
                      <td className="px-2 py-1 text-slate-500">{new Date(e.modifiedAt).toLocaleString([], { dateStyle: "short", timeStyle: "short" })}</td>
                      <td className="px-2 py-1 text-slate-500">{e.modifiedBy}</td>
                      <td className="px-2 py-1 text-right text-slate-500">{e.isFolder ? "" : size(e.sizeBytes)}</td>
                    </tr>
                  ))}
                  {!listing.entries.length && (
                    <tr>
                      <td className="px-2 py-3 text-slate-400">This folder is empty.</td>
                    </tr>
                  )}
                </tbody>
              </table>
              <p className="mt-2 text-slate-400">Double-click a folder to open it, or a file to view it.</p>
            </div>
          )}
        </main>
      </div>
      {file && (
        <div className="absolute inset-0 z-10 flex items-center justify-center bg-black/30" role="dialog" aria-label={file.path}>
          <div className="flex h-[70%] w-[80%] max-w-2xl flex-col rounded border border-slate-300 bg-white shadow-xl">
            <div className="flex items-center gap-2 border-b border-slate-200 px-2 py-1.5">
              <File className="h-3.5 w-3.5" /> <span className="truncate font-mono">{file.path}</span>
              {file.readOnly && <span className="rounded bg-slate-100 px-1.5 text-[10px]">Read-only</span>}
              <button onClick={() => setFile(null)} className="ml-auto rounded p-1 hover:bg-slate-100" aria-label="Close">
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
            {file.binary ? (
              <p className="p-3 text-slate-500">This file type can&apos;t be previewed here.</p>
            ) : (
              <textarea value={file.content} onChange={(e) => setFile({ ...file, content: e.target.value })} readOnly={file.readOnly} className="flex-1 resize-none p-2 font-mono text-xs outline-none" aria-label="File contents" />
            )}
            {!file.binary && (
              <div className="flex justify-end gap-2 border-t border-slate-200 p-2">
                <button
                  onClick={async () => {
                    if (await act({ op: "write", path: file.path, content: file.content })) {
                      setFile(null);
                      refresh();
                    }
                  }}
                  className="rounded bg-sky-600 px-3 py-1 text-white"
                >
                  Save
                </button>
              </div>
            )}
            {error && <p className="border-t border-red-200 bg-red-50 px-2 py-1 text-red-700">{error.error}</p>}
          </div>
        </div>
      )}
    </div>
  );
}

function ToolButton({ onClick, icon, label, disabled }: { onClick: () => void; icon: React.ReactNode; label: string; disabled?: boolean }) {
  return (
    <button onClick={onClick} disabled={disabled} className="flex items-center gap-1 rounded border border-slate-200 px-1.5 py-0.5 hover:bg-slate-100 disabled:opacity-40">
      {icon} {label}
    </button>
  );
}

function DriveIcon({ d }: { d: Drive }) {
  return (
    <span className="relative inline-block">
      <HardDrive className={`h-3.5 w-3.5 ${d.status === "OK" ? "text-slate-600" : "text-slate-400"}`} />
      {d.status !== "OK" && <X className="absolute -bottom-1 -right-1 h-2.5 w-2.5 rounded-full bg-red-600 text-white" aria-label="disconnected" />}
    </span>
  );
}

function ThisPc({ pc, technician, open, act, reload, mapping, setMapping }: { pc: PcView; technician: boolean; open: (letter: string) => void; act: (b: Record<string, unknown>) => Promise<unknown>; reload: () => Promise<void>; mapping: boolean; setMapping: (v: boolean) => void }) {
  const [letter, setLetter] = useState("");
  const [path, setPath] = useState("");
  const [persistent, setPersistent] = useState(true);
  const [other, setOther] = useState(false);
  const [user, setUser] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  const used = new Set(["A:", "B:", "C:", "D:", ...pc.drives.map((d) => d.letter)]);
  const free = "EFGHIJKLMNOPQRSTUVWXYZ".split("").map((l) => `${l}:`).filter((l) => !used.has(l));
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-2">
        <span className="flex items-center gap-1.5 rounded border border-slate-200 px-3 py-2">
          <HardDrive className="h-4 w-4" /> Windows (C:)
        </span>
      </div>
      <div>
        <div className="mb-1 flex items-center gap-2">
          <p className="font-medium">Network locations</p>
          {technician && (
            <>
              <button onClick={() => setMapping(!mapping)} className="rounded border border-slate-300 px-2 py-0.5 hover:bg-slate-100">
                Map network drive…
              </button>
              <button
                onClick={async () => {
                  const r = (await act({ op: "gpupdate" })) as { added?: string[]; removed?: string[] } | null;
                  if (r) setMsg(`Computer and user policy updated. ${r.added?.length ? `Added ${r.added.join(", ")}. ` : ""}${r.removed?.length ? `Removed ${r.removed.join(", ")}.` : ""}`);
                  await reload();
                }}
                className="rounded border border-slate-300 px-2 py-0.5 hover:bg-slate-100"
                title="gpupdate /force as the signed-in user"
              >
                Refresh Group Policy
              </button>
            </>
          )}
        </div>
        {msg && <p className="mb-1 text-emerald-700">{msg}</p>}
        {mapping && technician && (
          <div className="mb-2 space-y-1 rounded border border-sky-200 bg-sky-50 p-2">
            <div className="flex flex-wrap items-center gap-2">
              Drive
              <select value={letter || free[free.length - 1] || ""} onChange={(e) => setLetter(e.target.value)} className="rounded border border-slate-300 px-1 py-0.5" aria-label="Drive letter">
                {free.map((l) => (
                  <option key={l}>{l}</option>
                ))}
              </select>
              Folder
              <input value={path} onChange={(e) => setPath(e.target.value)} placeholder="\\server\share" className="w-56 rounded border border-slate-300 px-1.5 py-0.5 font-mono" aria-label="Folder" />
            </div>
            <label className="flex items-center gap-1">
              <input type="checkbox" checked={persistent} onChange={(e) => setPersistent(e.target.checked)} /> Reconnect at sign-in
            </label>
            <label className="flex items-center gap-1">
              <input type="checkbox" checked={other} onChange={(e) => setOther(e.target.checked)} /> Connect using different credentials
              {other && <input value={user} onChange={(e) => setUser(e.target.value)} placeholder="username" className="ml-1 w-32 rounded border border-slate-300 px-1.5 py-0.5" aria-label="Username" />}
            </label>
            <button
              onClick={async () => {
                if (await act({ op: "map", letter: letter || free[free.length - 1], uncPath: path, persistent, username: other ? user : null })) {
                  setMapping(false);
                  setPath("");
                  await reload();
                }
              }}
              className="rounded bg-sky-600 px-3 py-1 text-white"
            >
              Finish
            </button>
          </div>
        )}
        <div className="grid gap-1.5 sm:grid-cols-2">
          {pc.drives.map((d) => (
            <div key={d.letter} data-drive={d.letter} className="flex items-start gap-2 rounded border border-slate-200 px-2 py-1.5">
              <DriveIcon d={d} />
              <button onClick={() => open(d.letter)} className="min-w-0 flex-1 text-left">
                <span className="block font-medium">
                  {d.shareName ?? d.uncPath.split("\\").pop()} ({d.uncPath}) ({d.letter})
                </span>
                <span className={`block ${d.status === "OK" ? "text-slate-500" : "text-red-600"}`}>
                  {d.status === "OK" ? `Connected · ${d.accessLabel}` : d.status === "DISCONNECTED" ? "Disconnected — open it to reconnect" : (d.error ?? "Unavailable")}
                </span>
                {technician && (
                  <span className="block text-[10px] text-slate-400">
                    {d.source === "GPO" ? `Group Policy: ${d.gpo}` : `Mapped by the user${d.persistent ? ", reconnects at sign-in" : ", not persistent"}`}
                    {d.credentialUser ? ` · saved credentials: ${d.credentialUser}` : ""}
                    {d.detail ? ` · ${d.detail}` : ""}
                  </span>
                )}
              </button>
              {technician && d.source === "USER" && (
                <button onClick={async () => { if (await act({ op: "unmap", letter: d.letter })) await reload(); }} className="rounded p-1 text-slate-500 hover:bg-slate-100" title="Disconnect" aria-label={`Disconnect ${d.letter}`}>
                  <Unplug className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          ))}
          {!pc.drives.length && <p className="text-slate-500">No network drives.</p>}
        </div>
      </div>
    </div>
  );
}
