"use client";

import { confirmRisk } from "@/store/riskStore";
import { useCallback, useEffect, useState } from "react";
import { Bluetooth, CheckCircle2, HardDrive, Printer as PrinterIcon, Usb, Wrench, XCircle } from "lucide-react";
import { Btn, Card, Row, Toggle, useAction } from "@/components/apps/settings/pages";
import type { PageProps } from "@/components/apps/settings/types";
import { org } from "@/lib/org";

interface PrinterRow {
  id: string;
  name: string;
  model: string;
  location: string;
  ipAddress: string;
  status: string;
  spoolerRunning: boolean;
  queuedJobs: number;
  driverName: string;
  consumablesStatus: string;
  isDefault: boolean;
}

interface DeviceSettings {
  display: { resolution: string; scale: number; nightLight: boolean; resolutions: string[]; scales: number[] };
  bluetooth: { supported: boolean; enabled: boolean; pairable: { name: string; kind: string }[] };
  peripherals: { id: string; name: string; kind: string; connection: string; connected: boolean }[];
  printers: PrinterRow[];
  otherPrinters: { id: string; name: string; location: string }[];
  remoteDesktop: { enabled: boolean; firewallBlocked: boolean };
  storage: {
    disk: { sizeGB: number; model: string; partitionStyle: string };
    volumes: { letter: string | null; label: string; fileSystem: string; sizeGB: number; freeGB: number | null; status: string; bitlocker: string }[];
  };
}

/** This computer's settings, reloaded when anything in the session changes it. */
function useDeviceSettings({ device, reload, revision }: PageProps) {
  const [settings, setSettings] = useState<DeviceSettings | null>(null);
  const load = useCallback(async () => {
    const res = await fetch(`/api/devices/${device.id}/settings`);
    if (res.ok) setSettings((await res.json()).settings);
  }, [device.id]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load on mount and after device changes
    load();
  }, [load, revision]);
  const after = useCallback(async () => {
    await reload();
    await load();
  }, [load, reload]);
  const action = useAction(after);
  const patch = (key: string, body: Record<string, unknown>, success: string) => action.run(key, `/api/devices/${device.id}/settings`, { method: "PATCH", body }, success);
  return { settings, patch, ...action };
}

const Loading = () => <p className="text-sm text-slate-500">Loading…</p>;

// ── System > Display ───────────────────────────────────────────────────────────

export function DisplayPage(props: PageProps) {
  const { settings, patch, busy } = useDeviceSettings(props);
  if (!settings) return <Loading />;
  const { display } = settings;
  return (
    <>
      <p className="mb-3 text-xs text-slate-500">Display settings for {props.device.hostname} only. Your remote view of the desktop doesn&rsquo;t change.</p>
      <Card
        title="Display resolution"
        subtitle="Applies to this computer's main display"
        right={
          <select value={display.resolution} disabled={busy === "res"} aria-label="Display resolution" onChange={(e) => patch("res", { action: "display", resolution: e.target.value }, `Resolution set to ${e.target.value}.`)} className="h-8 rounded border border-slate-300 bg-white px-2 text-xs">
            {display.resolutions.map((r) => (
              <option key={r}>{r}</option>
            ))}
          </select>
        }
      />
      <Card
        title="Scale"
        subtitle="Size of text, apps and other items"
        right={
          <select value={display.scale} disabled={busy === "scale"} aria-label="Display scale" onChange={(e) => patch("scale", { action: "display", scale: Number(e.target.value) }, `Scale set to ${e.target.value}%.`)} className="h-8 rounded border border-slate-300 bg-white px-2 text-xs">
            {display.scales.map((s) => (
              <option key={s} value={s}>
                {s}%
              </option>
            ))}
          </select>
        }
      />
      <Card title="Night light" subtitle="Warmer colors to reduce blue light" right={<Toggle label="Night light" on={display.nightLight} disabled={busy === "night"} onChange={(v) => patch("night", { action: "display", nightLight: v }, `Night light turned ${v ? "on" : "off"}.`)} />} />
    </>
  );
}

// ── System > Storage ───────────────────────────────────────────────────────────

export function StoragePage(props: PageProps) {
  const { settings } = useDeviceSettings(props);
  if (!settings) return <Loading />;
  const { disk, volumes } = settings.storage;
  return (
    <>
      <Card title={disk.model} subtitle={`${disk.sizeGB} GB · ${disk.partitionStyle}`} right={<HardDrive size={18} className="text-slate-500" />} />
      {volumes.map((v) => {
        const used = v.freeGB === null ? null : Math.round((v.sizeGB - v.freeGB) * 10) / 10;
        return (
          <Card key={v.label} title={`${v.letter ? `${v.letter} ` : ""}${v.label}`} subtitle={`${v.sizeGB} GB ${v.fileSystem} · ${v.status} · BitLocker ${v.bitlocker}`}>
            {used !== null && (
              <div>
                <div className="h-2 overflow-hidden rounded bg-slate-200" role="progressbar" aria-label={`${v.label} used space`} aria-valuenow={used} aria-valuemin={0} aria-valuemax={v.sizeGB}>
                  <div className="h-full bg-blue-700" style={{ width: `${(used / v.sizeGB) * 100}%` }} />
                </div>
                <p className="mt-1 text-xs text-slate-500">
                  {used} GB used · {v.freeGB} GB free
                </p>
              </div>
            )}
          </Card>
        );
      })}
    </>
  );
}

// ── System > Remote Desktop ────────────────────────────────────────────────────

export function RemoteDesktopCard({ device, reload }: Pick<PageProps, "device" | "reload">) {
  const { busy, run } = useAction(reload);
  return (
    <Card
      title="Remote Desktop"
      subtitle={device.remoteDesktopEnabled ? `On: support staff can connect to ${device.hostname}.` : `Off: Remote Desktop connections to ${device.hostname} are refused.`}
      right={
        <Toggle
          label="Remote Desktop"
          on={device.remoteDesktopEnabled}
          disabled={busy === "rdp"}
          onChange={(v) => {
            if (!v && !confirm(`Turn off Remote Desktop on ${device.hostname}? This Remote Desktop session will disconnect.`)) return;
            run("rdp", `/api/devices/${device.id}/settings`, { method: "PATCH", body: { action: "remote-desktop", enabled: v } }, `Remote Desktop turned ${v ? "on" : "off"}.`);
          }}
        />
      }
    />
  );
}

// ── Bluetooth & devices ────────────────────────────────────────────────────────

export function DevicesPage(props: PageProps) {
  const { settings, patch, busy, run } = useDeviceSettings(props);
  const [addPrinter, setAddPrinter] = useState("");
  const [pair, setPair] = useState("");
  const [report, setReport] = useState<Record<string, string[]>>({});
  const [open, setOpen] = useState<string | null>(null);
  if (!settings) return <Loading />;
  const { bluetooth } = settings;

  /** The Windows printer troubleshooter: fixes what a workstation can fix, reports the rest. */
  async function troubleshoot(p: PrinterRow) {
    const steps: string[] = [];
    if (!p.spoolerRunning && (await run(`ts-${p.id}`, `/api/printers/${p.id}/actions`, { method: "POST", body: { action: "restart-spooler" } }))) steps.push("Fixed: the Print Spooler service was stopped, so it was restarted.");
    if (p.queuedJobs > 0 && (await run(`ts-${p.id}`, `/api/printers/${p.id}/actions`, { method: "POST", body: { action: "clear-queue" } }))) steps.push(`Fixed: cleared ${p.queuedJobs} stuck job(s) from the queue.`);
    if (p.status !== "Online") steps.push(`Not fixed: the printer reports "${p.status}" and isn't responding on ${p.ipAddress}. Check it in Printer Management (power, network, driver).`);
    if (p.consumablesStatus !== "OK") steps.push(`Not fixed: ${p.consumablesStatus}. Someone needs to attend to the printer.`);
    if (!steps.length) steps.push("The troubleshooter didn't find any problems.");
    setReport((r) => ({ ...r, [p.id]: steps }));
  }

  return (
    <>
      <Card
        title="Bluetooth"
        subtitle={bluetooth.supported ? (bluetooth.enabled ? "On: discoverable to paired devices" : "Off") : `${props.device.hostname} doesn't have a Bluetooth adapter.`}
        right={bluetooth.supported ? <Toggle label="Bluetooth" on={bluetooth.enabled} disabled={busy === "bt"} onChange={(v) => patch("bt", { action: "bluetooth", enabled: v }, `Bluetooth turned ${v ? "on" : "off"}.`)} /> : <Bluetooth size={16} className="text-slate-400" />}
      >
        {bluetooth.supported && bluetooth.pairable.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <select value={pair} onChange={(e) => setPair(e.target.value)} aria-label="Bluetooth device to pair" className="h-8 rounded border border-slate-300 bg-white px-2">
              <option value="">Nearby devices…</option>
              {bluetooth.pairable.map((p) => (
                <option key={p.name}>{p.name}</option>
              ))}
            </select>
            <Btn
              disabled={!pair || !bluetooth.enabled}
              busy={busy === "pair"}
              onClick={async () => {
                if (await patch("pair", { action: "peripheral-pair", name: pair }, `${pair} paired.`)) setPair("");
              }}
            >
              Pair
            </Btn>
          </div>
        )}
      </Card>

      <h2 className="mb-2 mt-4 text-sm font-semibold">Connected devices</h2>
      {settings.peripherals.length === 0 && <p className="mb-2 text-xs text-slate-500">No devices attached to this computer.</p>}
      {settings.peripherals.map((p) => (
        <Card
          key={p.id}
          title={p.name}
          subtitle={`${p.kind} · ${p.connection} · ${p.connected ? "Connected" : "Not connected"}`}
          right={
            <div className="flex items-center gap-2">
              {p.connection === "Bluetooth" ? <Bluetooth size={14} className="text-slate-400" /> : <Usb size={14} className="text-slate-400" />}
              <Btn busy={busy === `c-${p.id}`} onClick={() => patch(`c-${p.id}`, { action: "peripheral-connection", peripheralId: p.id, connected: !p.connected }, `${p.name} ${p.connected ? "disconnected" : "connected"}.`)}>
                {p.connected ? "Disconnect" : "Connect"}
              </Btn>
              <Btn busy={busy === `r-${p.id}`} onClick={() => patch(`r-${p.id}`, { action: "peripheral-remove", peripheralId: p.id }, `${p.name} removed.`)}>
                Remove
              </Btn>
            </div>
          }
        />
      ))}

      <h2 className="mb-2 mt-4 text-sm font-semibold">Printers &amp; scanners</h2>
      <Card title="Add a printer" subtitle={`Connects a shared ${org().shortName} printer to ${props.device.hostname} only.`}>
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <select value={addPrinter} onChange={(e) => setAddPrinter(e.target.value)} aria-label="Printer to add" className="h-8 max-w-xs rounded border border-slate-300 bg-white px-2">
            <option value="">Choose a printer…</option>
            {settings.otherPrinters.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} ({p.location})
              </option>
            ))}
          </select>
          <Btn
            primary
            disabled={!addPrinter}
            busy={busy === "add"}
            onClick={async () => {
              if (await patch("add", { action: "printer-add", printerId: addPrinter }, "Printer added.")) setAddPrinter("");
            }}
          >
            Add
          </Btn>
        </div>
      </Card>
      {settings.printers.length === 0 && <p className="mb-2 text-xs text-slate-500">No printers are installed on this computer.</p>}
      {settings.printers.map((p) => (
        <Card
          key={p.id}
          title={`${p.name}${p.isDefault ? " (default)" : ""}`}
          subtitle={`${p.model} · ${p.location}`}
          right={
            <span className={`flex items-center gap-1 text-xs ${p.status === "Online" && p.spoolerRunning ? "text-emerald-700" : "text-red-600"}`}>
              <PrinterIcon size={13} />
              {p.status}
              {p.queuedJobs ? ` · ${p.queuedJobs} in queue` : ""}
            </span>
          }
        >
          <div className="flex flex-wrap gap-2">
            {!p.isDefault && (
              <Btn busy={busy === `d-${p.id}`} onClick={() => patch(`d-${p.id}`, { action: "printer-default", printerId: p.id }, `${p.name} is now the default printer on this computer.`)}>
                Set as default
              </Btn>
            )}
            <Btn onClick={() => setOpen(open === p.id ? null : p.id)}>{open === p.id ? "Hide details" : "Printer properties"}</Btn>
            <Btn busy={busy === `ts-${p.id}`} onClick={() => troubleshoot(p)}>
              Run the troubleshooter
            </Btn>
            <Btn disabled={!p.queuedJobs} busy={busy === `clear-${p.id}`} onClick={() => run(`clear-${p.id}`, `/api/printers/${p.id}/actions`, { method: "POST", body: { action: "clear-queue" } }, "Cancelled all documents on the shared print queue.")}>
              Cancel all documents
            </Btn>
            <Btn busy={busy === `rm-${p.id}`} onClick={async () => { if (await confirmRisk("DEVICE_PRINTER_REMOVE", `Remove ${p.name} from this computer?`, [p.id])) patch(`rm-${p.id}`, { action: "printer-remove", printerId: p.id }, `${p.name} removed from this computer.`); }}>
              Remove
            </Btn>
          </div>
          {open === p.id && (
            <dl className="mt-3 grid grid-cols-[140px_1fr] gap-y-1 text-xs">
              <Row k="Port" v={p.ipAddress} />
              <Row k="Driver" v={p.driverName} />
              <Row k="Print spooler" v={p.spoolerRunning ? "Running" : "Stopped"} />
              <Row k="Supplies" v={p.consumablesStatus} />
            </dl>
          )}
          {report[p.id] && (
            <ul className="mt-3 space-y-1 rounded bg-slate-50 p-2 text-xs" data-testid="troubleshooter-report">
              {report[p.id].map((s) => (
                <li key={s}>{s}</li>
              ))}
            </ul>
          )}
        </Card>
      ))}
    </>
  );
}

// ── System > Troubleshoot ──────────────────────────────────────────────────────

const CORPORATE_DNS = "10.10.1.10,10.10.1.11";

export function TroubleshootPage({ device, reload }: PageProps) {
  const { busy, run } = useAction(reload);
  const [report, setReport] = useState<string[] | null>(null);
  const setStatus = (name: string, status: "Running" | "Stopped") => run(`svc-${name}`, `/api/devices/${device.id}/services/${name}`, { method: "PATCH", body: { status } }, `${name} is now ${status}.`);

  /** Diagnoses this device's real network state and restarts the services it safely can. */
  async function networkTroubleshooter() {
    const steps: string[] = [];
    for (const name of ["Dhcp", "Dnscache"]) {
      const service = device.services.find((s) => s.serviceName === name);
      if (service && service.status !== "Running") {
        if (service.startType === "Disabled") steps.push(`Not fixed: ${service.displayName} is disabled. Change its startup type in Services first.`);
        else if (await setStatus(name, "Running")) steps.push(`Fixed: restarted ${service.displayName}.`);
      }
    }
    if (!device.ethernetEnabled && !device.wifiEnabled) steps.push("Not fixed: both network adapters are disabled. Turn one on in Network & internet.");
    if (device.dnsServers !== CORPORATE_DNS) steps.push(`Not fixed: DNS servers are ${device.dnsServers.replaceAll(",", ", ")}, not the corporate servers. Change them in Network & internet.`);
    setReport(steps.length ? steps : ["The troubleshooter didn't find any problems."]);
  }

  return (
    <>
      <Card title="Network troubleshooter" subtitle="Checks this computer's services, adapters and DNS servers." right={<Btn busy={busy === "svc-Dhcp" || busy === "svc-Dnscache"} onClick={networkTroubleshooter}><Wrench size={12} /> Run</Btn>}>
        {report && (
          <ul className="space-y-1 rounded bg-slate-50 p-2 text-xs" data-testid="network-troubleshooter-report">
            {report.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ul>
        )}
      </Card>
      <h2 className="mb-2 mt-4 text-sm font-semibold">Windows services</h2>
      {device.services.map((s) => {
        const running = s.status === "Running";
        return (
          <Card
            key={s.serviceName}
            title={s.displayName}
            subtitle={`${s.serviceName} · Startup: ${s.startType}`}
            right={
              <div className="flex items-center gap-2 text-xs">
                <span className={`flex items-center gap-1 ${running ? "text-emerald-700" : "text-red-600"}`}>
                  {running ? <CheckCircle2 size={13} /> : <XCircle size={13} />} {s.status}
                </span>
                <Btn busy={busy === `svc-${s.serviceName}`} onClick={() => setStatus(s.serviceName, running ? "Stopped" : "Running")}>
                  {running ? "Stop" : "Start"}
                </Btn>
              </div>
            }
          />
        );
      })}
    </>
  );
}
