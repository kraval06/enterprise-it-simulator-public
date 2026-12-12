"use client";

import { useEffect, useState } from "react";
import { Server, Router, Wifi, Network as NetworkIcon } from "lucide-react";
import { useToastStore } from "@/store/toastStore";
import { confirmRisk } from "@/store/riskStore";
import { useOperator } from "@/components/desktop/OperatorContext";
import FileServerManagerApp from "@/components/apps/file-server-manager/FileServerManagerApp";
import InfraConsolePanel from "./InfrastructurePanel";

interface NetworkResource {
  id: string;
  type: string;
  name: string;
  ipAddress: string;
  subnet: string;
  vlan: number | null;
  status: string;
  notes: string | null;
}

const STATUS_STYLES: Record<string, string> = {
  Online: "bg-emerald-100 text-emerald-700",
  Offline: "bg-red-100 text-red-700",
  Degraded: "bg-amber-100 text-amber-700",
};

const TYPE_ICONS: Record<string, typeof Server> = {
  DOMAIN_CONTROLLER: Server,
  DNS_SERVER: Server,
  DHCP_SERVER: Server,
  FILE_SERVER: Server,
  PRINT_SERVER: Server,
  APP_SERVER: Server,
  SWITCH: NetworkIcon,
  ROUTER: Router,
  ACCESS_POINT: Wifi,
  VPN_GATEWAY: Router,
};

export default function NetworkAdminApp() {
  const [tab, setTab] = useState<"infrastructure" | "console" | "shares">("infrastructure");
  return (
    <div className="flex h-full flex-col">
      <div className="flex gap-1 border-b border-slate-200 bg-slate-50 px-3 pt-2 text-xs">
        {(
          [
            ["infrastructure", "Infrastructure"],
            ["console", "Services and Maintenance"],
            ["shares", "File Shares"],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            onClick={() => setTab(id)}
            className={`rounded-t px-3 py-1.5 ${tab === id ? "border border-b-white border-slate-200 bg-white font-medium text-slate-800" : "text-slate-500 hover:text-slate-800"}`}
          >
            {label}
          </button>
        ))}
      </div>
      {/* Both tabs stay mounted so switching keeps each tab's selection and scroll. */}
      <div className={`min-h-0 flex-1 ${tab === "infrastructure" ? "" : "hidden"}`}>
        <InfrastructurePanel />
      </div>
      <div className={`min-h-0 flex-1 ${tab === "console" ? "" : "hidden"}`}>
        <InfraConsolePanel />
      </div>
      <div className={`min-h-0 flex-1 ${tab === "shares" ? "" : "hidden"}`}>
        <FileServerManagerApp />
      </div>
    </div>
  );
}

function InfrastructurePanel() {
  const [resources, setResources] = useState<NetworkResource[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const push = useToastStore((s) => s.push);
  const operator = useOperator();

  async function load() {
    try {
      const res = await fetch("/api/network-resources");
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !Array.isArray(data.resources)) throw new Error(typeof data.error === "string" ? data.error : `The server answered ${res.status}.`);
      setResources(data.resources);
      setLoadError(null);
    } catch (err) {
      // Never leave an old inventory on screen as if it were current.
      setResources([]);
      setLoadError(err instanceof Error && err.message ? err.message : "The request failed.");
    }
  }

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional fetch on mount
    load();
  }, []);

  async function restoreAll() {
    setBusy("*");
    const res = await fetch("/api/network-resources/restore-all", { method: "POST" });
    const data = await res.json().catch(() => ({}));
    setBusy(null);
    if (!res.ok) {
      push("error", data.error ?? "Couldn't restore the resources.");
      return;
    }
    const n = data.restored?.length ?? 0;
    const still: string[] = data.stillDown ?? [];
    push(still.length ? "error" : "success", `${n} resource${n === 1 ? "" : "s"} restored.${still.length ? ` Still down because a service is stopped: ${still.join(", ")} (see Services and Maintenance).` : ""}`);
    await load();
  }

  async function toggleStatus(resource: NetworkResource) {
    const newStatus = resource.status === "Online" ? "Offline" : "Online";
    if (newStatus === "Offline" && !(await confirmRisk("NETWORK_RESOURCE_STATUS_CHANGE", `Simulate an outage on ${resource.name}?`, [resource.id]))) return;
    setBusy(resource.id);
    const res = await fetch(`/api/network-resources/${resource.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: newStatus }),
    });
    const data = await res.json();
    setBusy(null);
    if (!res.ok) {
      push("error", data.error ?? "Failed to update");
      return;
    }
    push(newStatus === "Online" ? "success" : "error", `${resource.name} is now ${newStatus}.`);
    await load();
  }

  const grouped = resources.reduce<Record<string, NetworkResource[]>>((acc, r) => {
    (acc[r.type] ??= []).push(r);
    return acc;
  }, {});

  return (
    <div className="mrta-scroll h-full overflow-auto p-4">
      <p className="mb-4 rounded border border-slate-200 bg-slate-50 p-3 text-xs text-slate-600">
        This is the live inventory that <code>ping</code> / <code>nslookup</code> / <code>Test-NetConnection</code> in
        the terminal actually consult. Toggling a resource offline here is a real fault-injection action
        (admin-only) — terminal commands referencing it will behave accordingly afterward.
      </p>
      {operator.role === "ADMIN" && (
        <p data-testid="network-outage-note" className="mb-4 rounded border border-slate-200 bg-slate-50 p-3 text-xs text-slate-600">
          Simulated outages generate monitoring alerts, not automatic tickets. You can create a ticket from an alert in Network Monitoring.
        </p>
      )}
      {loadError && (
        <div role="alert" data-testid="network-load-error" className="mb-4 flex items-center gap-3 rounded border border-red-200 bg-red-50 p-3 text-xs text-red-800">
          <span className="flex-1">
            <strong>Couldn&apos;t load the network inventory.</strong> {loadError}
          </span>
          <button onClick={load} data-testid="network-load-retry" className="shrink-0 rounded border border-red-300 bg-white px-3 py-1.5 font-medium hover:bg-red-100">
            Try again
          </button>
        </div>
      )}
      {operator.role === "ADMIN" && resources.some((r) => r.status !== "Online") && (
        <div role="status" data-testid="network-outage-banner" className="mb-4 flex items-center gap-3 rounded border border-red-200 bg-red-50 p-3 text-xs text-red-800">
          <span className="flex-1">
            <strong>{resources.filter((r) => r.status !== "Online").length} of {resources.length} resources are down.</strong> Anything that depends on them fails too:
            Remote Desktop, ping, DNS, sign-in and file shares. Restore all ends the simulated outages; a resource with a really stopped service stays down until that service is fixed.
          </span>
          <button onClick={restoreAll} disabled={busy !== null} data-testid="network-restore-all" className="shrink-0 rounded bg-red-700 px-3 py-1.5 font-medium text-white hover:bg-red-800 disabled:opacity-60">
            Restore all
          </button>
        </div>
      )}
      {Object.entries(grouped).map(([type, items]) => {
        const Icon = TYPE_ICONS[type] ?? Server;
        return (
          <div key={type} className="mb-4">
            <h3 className="mb-1 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-slate-500">
              <Icon size={13} /> {type.replaceAll("_", " ")} ({items.length})
            </h3>
            <table className="w-full border-collapse text-xs">
              <tbody>
                {items.map((r) => (
                  <tr key={r.id} className="border-b border-slate-100">
                    <td className="px-2 py-1.5 font-medium text-slate-800">{r.name}</td>
                    <td className="px-2 py-1.5 font-mono text-slate-500">{r.ipAddress}</td>
                    <td className="px-2 py-1.5 text-slate-500">{r.subnet}</td>
                    <td className="px-2 py-1.5 text-slate-500">{r.vlan ?? "—"}</td>
                    <td className="px-2 py-1.5">
                      <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${STATUS_STYLES[r.status]}`}>{r.status}</span>
                    </td>
                    <td className="px-2 py-1.5 text-right">
                      {operator.role === "ADMIN" ? (
                        <button
                          onClick={() => toggleStatus(r)}
                          disabled={busy === r.id || busy === "*"}
                          className="rounded bg-slate-700 px-2 py-1 text-[11px] font-medium text-white disabled:opacity-60"
                        >
                          {r.status === "Online" ? "Simulate outage" : "Restore"}
                        </button>
                      ) : (
                        <span className="text-slate-300">admin only</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      })}
    </div>
  );
}
