"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, MonitorX, TriangleAlert } from "lucide-react";
import DevicePicker from "./DevicePicker";
import RemoteSession from "./RemoteSession";
import { decideConnectRequest, useRemoteDesktopStore } from "@/store/remoteDesktopStore";
import { useWindowStore } from "@/store/windowStore";
import { useToastStore } from "@/store/toastStore";
import type { RemoteAccessResult, RemoteSessionMode } from "@/server/services/remoteAccessService";

interface Target {
  deviceId: string;
  hostname: string;
}
interface ActiveSession extends Target {
  mode: RemoteSessionMode;
  warnings: string[];
}

async function postSession(deviceId: string, body: { action: "connect" | "disconnect"; mode: RemoteSessionMode }): Promise<RemoteAccessResult | null> {
  try {
    const res = await fetch(`/api/devices/${deviceId}/remote-session`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), keepalive: true });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

export default function RemoteDesktopApp() {
  const [session, setSession] = useState<ActiveSession | null>(null);
  const [connecting, setConnecting] = useState<string | null>(null);
  const [failure, setFailure] = useState<{ target: Target; result: RemoteAccessResult } | null>(null);
  const [switchTo, setSwitchTo] = useState<Target | null>(null);
  const request = useRemoteDesktopStore((s) => s.request);
  const clearRequest = useRemoteDesktopStore((s) => s.clearRequest);
  const push = useToastStore((s) => s.push);
  const sessionRef = useRef(session);
  useEffect(() => {
    sessionRef.current = session;
  }, [session]);

  /** The new session replaces the old one only if it actually connects. */
  const connect = useCallback(
    async (target: Target, mode: RemoteSessionMode = "rdp") => {
      setSwitchTo(null);
      setFailure(null);
      setConnecting(target.hostname);
      const result = await postSession(target.deviceId, { action: "connect", mode });
      setConnecting(null);
      if (!result) {
        push("error", `Couldn't reach the simulator to connect to ${target.hostname}.`);
        return;
      }
      if (!result.ok) {
        setFailure({ target, result });
        return;
      }
      const old = sessionRef.current;
      if (old && old.deviceId !== target.deviceId) void postSession(old.deviceId, { action: "disconnect", mode: old.mode });
      setSession({ deviceId: target.deviceId, hostname: result.hostname ?? target.hostname, mode, warnings: result.warnings });
    },
    [push]
  );

  const disconnect = useCallback(() => {
    const old = sessionRef.current;
    if (old) void postSession(old.deviceId, { action: "disconnect", mode: old.mode });
    setSession(null);
  }, []);

  // A request from another console, such as Intune's device details.
  useEffect(() => {
    if (!request) return;
    clearRequest(request.nonce);
    const target = { deviceId: request.deviceId, hostname: request.hostname };
    const decision = decideConnectRequest(session?.deviceId ?? null, request.deviceId);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- acting on an external request
    if (decision === "connect") void connect(target);
    else if (decision === "confirm-switch") setSwitchTo(target);
    // "already-connected": launching the app has already brought the session to the front.
  }, [request, session?.deviceId, clearRequest, connect]);

  // Closing the Remote Desktop window ends the session, so record that. The check after
  // the timeout skips React's development-only unmount and remount.
  useEffect(
    () => () => {
      setTimeout(() => {
        const current = sessionRef.current;
        if (current && !useWindowStore.getState().windows.some((w) => w.appId === "remote-desktop")) void postSession(current.deviceId, { action: "disconnect", mode: current.mode });
      }, 0);
    },
    []
  );

  return (
    <div className="relative h-full">
      {session ? (
        <RemoteSession
          key={session.deviceId}
          deviceId={session.deviceId}
          mode={session.mode}
          warnings={session.warnings}
          onDisconnect={disconnect}
          onSessionChange={(mode, warnings) => setSession((old) => (old ? { ...old, mode, warnings } : old))}
        />
      ) : (
        <DevicePicker onConnect={(deviceId, hostname) => connect({ deviceId, hostname })} />
      )}

      {connecting && (
        <div className="absolute inset-0 z-[100001] flex items-center justify-center bg-black/30" data-testid="remote-connecting">
          <p className="flex items-center gap-2 rounded bg-white px-4 py-3 text-sm text-slate-700 shadow-xl">
            <Loader2 size={15} className="animate-spin text-blue-700" /> Connecting to {connecting}…
          </p>
        </div>
      )}

      {failure && (
        <Dialog testId="remote-failure" title={`Can't connect to ${failure.result.hostname ?? failure.target.hostname}`} icon={<MonitorX size={18} className="text-red-600" />}>
          <p className="text-xs text-slate-600" data-code={failure.result.code} data-testid="remote-failure-message">
            {failure.result.message}
          </p>
          <div className="mt-4 flex flex-wrap justify-end gap-2 text-xs">
            <button onClick={() => setFailure(null)} className="rounded border border-slate-300 px-3 py-1.5 hover:bg-slate-50">
              {session ? `Back to ${session.hostname}` : "Close"}
            </button>
            <button onClick={() => connect(failure.target)} className="rounded border border-slate-300 px-3 py-1.5 hover:bg-slate-50">
              Try again
            </button>
            {failure.result.outOfBandAvailable && (
              <button data-testid="remote-open-oob" onClick={() => connect(failure.target, "oob")} className="rounded bg-blue-700 px-3 py-1.5 font-medium text-white hover:bg-blue-800">
                Open out-of-band console
              </button>
            )}
          </div>
        </Dialog>
      )}

      {switchTo && session && (
        <Dialog testId="remote-switch" title={`Connect to ${switchTo.hostname}?`} icon={<TriangleAlert size={18} className="text-amber-500" />}>
          <p className="text-xs text-slate-600">You&rsquo;re connected to {session.hostname}. Connecting to {switchTo.hostname} ends that session, and any windows open in it will close.</p>
          <div className="mt-4 flex flex-wrap justify-end gap-2 text-xs">
            <button data-testid="remote-switch-stay" onClick={() => setSwitchTo(null)} className="rounded border border-slate-300 px-3 py-1.5 hover:bg-slate-50">
              Stay on {session.hostname}
            </button>
            <button data-testid="remote-switch-confirm" onClick={() => connect(switchTo)} className="rounded bg-blue-700 px-3 py-1.5 font-medium text-white hover:bg-blue-800">
              Disconnect and connect
            </button>
          </div>
        </Dialog>
      )}
    </div>
  );
}

function Dialog({ title, icon, testId, children }: { title: string; icon: React.ReactNode; testId: string; children: React.ReactNode }) {
  return (
    <div className="absolute inset-0 z-[100001] flex items-center justify-center bg-black/40 p-4">
      <div role="alertdialog" aria-label={title} data-testid={testId} className="w-full max-w-md rounded-lg bg-white p-5 shadow-2xl">
        <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold text-slate-800">
          {icon} {title}
        </h2>
        {children}
      </div>
    </div>
  );
}
