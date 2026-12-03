"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";
import { useWindowStore, TASKBAR_HEIGHT } from "@/store/windowStore";
import { APP_REGISTRY, getAppDefinition, launchApp } from "@/components/desktop/appRegistry";
import { layoutDesktopIcons, DESKTOP_ICON_METRICS } from "@/components/desktop/desktopIconLayout";
import Window from "@/components/desktop/Window";
import Taskbar from "@/components/desktop/Taskbar";
import StartMenu from "@/components/desktop/StartMenu";
import ToastHost from "@/components/desktop/ToastHost";
import RiskConfirmHost from "@/components/shared/RiskConfirmHost";
import { OperatorProvider, type OperatorInfo } from "@/components/desktop/OperatorContext";
import { useToastStore } from "@/store/toastStore";
import { useSessionUiStore } from "@/store/sessionUiStore";
import WorkloadPicker from "@/components/desktop/WorkloadPicker";
import EndSessionDialog from "@/components/desktop/EndSessionDialog";
import ChangePasswordDialog from "@/components/desktop/ChangePasswordDialog";
import type { SimulationStatus } from "@/lib/client/simulationTypes";

const DESKTOP_SHORTCUTS: (typeof APP_REGISTRY)[number]["id"][] = [
  "employee-directory",
  "service-desk",
  "asset-management",
  "active-directory",
  "entra-id",
  "intune",
  "knowledge-base",
  "powershell",
  "remote-desktop",
  "network-admin",
  "network-monitor",
  "file-server-manager",
  "printer-management",
  "training",
  "audit-log",
  "admin-panel",
];

function subscribeToResize(onChange: () => void) {
  window.addEventListener("resize", onChange);
  return () => window.removeEventListener("resize", onChange);
}

/** Live desktop height available for icons: the viewport minus the taskbar. */
function useDesktopHeight() {
  return useSyncExternalStore(
    subscribeToResize,
    () => window.innerHeight - TASKBAR_HEIGHT,
    () => 800 - TASKBAR_HEIGHT
  );
}

export default function Desktop({ operator, startRequested = false }: { operator: OperatorInfo; startRequested?: boolean }) {
  const {
    windows,
    closeWindow,
    startMenuOpen,
    setStartMenu,
    toggleStartMenu,
    snapPreview,
    snapWindow,
    minimizeWindow,
  } = useWindowStore();
  const push = useToastStore((s) => s.push);
  const seenTicketIds = useRef<Set<string> | null>(null);
  const desktopHeight = useDesktopHeight();
  const iconPlacements = layoutDesktopIcons(DESKTOP_SHORTCUTS.length, desktopHeight);
  const router = useRouter();
  const [simulation, setSimulation] = useState<SimulationStatus | null>(null);
  const [pickerDismissed, setPickerDismissed] = useState(false);
  const { endSessionOpen, setEndSessionOpen, changePasswordOpen, setChangePasswordOpen } = useSessionUiStore();

  const loadSimulation = useCallback(async () => {
    const res = await fetch("/api/simulation").catch(() => null);
    if (res?.ok) setSimulation(await res.json());
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- initial fetch + polling
    loadSimulation();
    const interval = setInterval(loadSimulation, 15_000);
    window.addEventListener("mrta:simulation-restarted", loadSimulation);
    return () => {
      clearInterval(interval);
      window.removeEventListener("mrta:simulation-restarted", loadSimulation);
    };
  }, [loadSimulation]);

  // The workload step: right after sign-in, and whenever no session is running.
  const showPicker = !!simulation && !pickerDismissed && (startRequested || !simulation.session);

  function closePicker() {
    setPickerDismissed(true);
    if (startRequested) router.replace("/desktop");
    loadSimulation();
  }

  // Automatic ticket transitions (resolved / reopened / closed) happen server-side as
  // the technician fixes things in any console — surface them wherever they're working,
  // and tell open Service Desk views to refresh.
  useEffect(() => {
    let since: string | null = null;
    let cancelled = false;
    async function poll() {
      try {
        const res = await fetch(`/api/tickets/events${since ? `?since=${encodeURIComponent(since)}` : ""}`);
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as { now: string; events: { id: string; action: string; details: string | null; ticket: { number: string; shortDescription: string } }[] };
        if (since !== null) {
          for (const e of data.events) {
            if (e.action === "AUTO_RESOLVED") push("success", `${e.ticket.number} resolved automatically — the fix was verified. It will close in 60 seconds.`);
            else if (e.action === "AUTO_REOPENED") push("error", `${e.ticket.number} reopened: ${e.details?.replace(/^Issue recurred before closure — /, "") ?? "the issue came back"}`);
            else if (e.action === "AUTO_CLOSED") push("info", `${e.ticket.number} closed.`);
            else if (e.action === "EMPLOYEE_REPLIED") push("info", `${e.ticket.number}: ${e.details ?? "the requester replied"}.`);
          }
          if (data.events.length) window.dispatchEvent(new CustomEvent("mrta:tickets-changed"));
        }
        since = data.now;
      } catch {
        // transient network/auth hiccup — next poll will catch up
      }
    }
    poll();
    const interval = setInterval(poll, 4_000);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [push]);

  // A Service Desk "Restart Simulation" replaces every ticket at once — re-baseline the
  // new-ticket notifier so it doesn't toast the whole fresh batch as "new arrivals".
  useEffect(() => {
    function onRestart() {
      seenTicketIds.current = null;
    }
    window.addEventListener("mrta:simulation-restarted", onRestart);
    return () => window.removeEventListener("mrta:simulation-restarted", onRestart);
  }, []);

  // System-wide "new ticket arrived" notifications, independent of whether Service Desk
  // is open — tickets can arrive on their own via the background ticket generator (see
  // Admin Control Panel > Incoming Tickets). The first poll only records a baseline so
  // opening the desktop doesn't toast every pre-existing open ticket.
  useEffect(() => {
    let cancelled = false;
    async function poll() {
      try {
        const res = await fetch("/api/tickets?status=NEW");
        if (!res.ok || cancelled) return;
        const data = await res.json();
        const ids = new Set<string>(data.tickets.map((t: { id: string }) => t.id));
        if (seenTicketIds.current === null) {
          seenTicketIds.current = ids;
          return;
        }
        let arrived = false;
        for (const t of data.tickets as { id: string; number: string; shortDescription: string; priority: string }[]) {
          if (!seenTicketIds.current.has(t.id)) {
            arrived = true;
            push(t.priority === "P1" ? "error" : "info", `New ticket ${t.number} (${t.priority}): ${t.shortDescription}`, { sound: true });
          }
        }
        seenTicketIds.current = ids;
        if (arrived) window.dispatchEvent(new CustomEvent("mrta:tickets-changed"));
      } catch {
        // transient network/auth hiccup — next poll will catch up
      }
    }
    poll();
    const interval = setInterval(poll, 10_000);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [push]);

  // Keyboard shortcuts. Escape closes the Start Menu, or (if it's already closed and
  // focus isn't inside a form field) closes the currently-focused window — matching
  // how Escape conventionally dismisses "the thing on top" in Windows. Ctrl+Alt+Arrow
  // snaps/restores/minimizes the focused window (mirrors Win+Arrow) and Ctrl+Alt+Space
  // toggles the Start Menu — chosen because neither combination is reserved by major
  // browsers, unlike plain Ctrl+W/Alt+Tab/the real Win key, which a page's JavaScript
  // can't reliably intercept anyway.
  useEffect(() => {
    function topWindow() {
      return windows.filter((w) => !w.minimized).sort((a, b) => b.zIndex - a.zIndex)[0];
    }

    function onKeyDown(e: KeyboardEvent) {
      const tag = (e.target as HTMLElement | null)?.tagName;
      const inFormField = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";

      if (e.key === "Escape") {
        if (startMenuOpen) {
          setStartMenu(false);
          return;
        }
        if (inFormField) return;
        const top = topWindow();
        if (top) closeWindow(top.id);
        return;
      }

      if (e.ctrlKey && e.altKey && e.key === " ") {
        e.preventDefault();
        toggleStartMenu();
        return;
      }

      if (e.ctrlKey && e.altKey && e.key.startsWith("Arrow")) {
        if (inFormField) return;
        const top = topWindow();
        if (!top) return;
        e.preventDefault();
        if (e.key === "ArrowLeft") snapWindow(top.id, "left");
        else if (e.key === "ArrowRight") snapWindow(top.id, "right");
        else if (e.key === "ArrowUp") snapWindow(top.id, "maximize");
        else if (e.key === "ArrowDown") minimizeWindow(top.id);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [windows, startMenuOpen, setStartMenu, closeWindow, toggleStartMenu, snapWindow, minimizeWindow]);

  return (
    <OperatorProvider operator={operator}>
      <div
        className="mrta-desktop-shell relative h-screen w-screen overflow-hidden select-none"
        style={{
          background:
            "linear-gradient(160deg, #0b3d91 0%, #123a6e 35%, #1b1f3b 100%)",
        }}
        onMouseDown={() => startMenuOpen && setStartMenu(false)}
      >
        {/* Desktop icons — fill top-to-bottom, wrapping into a new column to the right
            whenever the next icon wouldn't fit above the taskbar (recomputed on resize). */}
        <div className="absolute inset-x-0 top-0" style={{ height: desktopHeight }}>
          {DESKTOP_SHORTCUTS.map((id, i) => {
            const app = getAppDefinition(id);
            const Icon = app.icon;
            const pos = iconPlacements[i];
            return (
              <button
                key={id}
                title={app.title}
                onDoubleClick={() => launchApp(app.id)}
                onKeyDown={(e) => e.key === "Enter" && launchApp(app.id)}
                className="absolute flex flex-col items-center gap-1 rounded p-1.5 text-center hover:bg-white/10 focus:bg-white/15"
                style={{ left: pos.left, top: pos.top, width: DESKTOP_ICON_METRICS.cellWidth, height: DESKTOP_ICON_METRICS.cellHeight }}
              >
                <div className="flex h-10 w-10 shrink-0 items-center justify-center drop-shadow-md">
                  <Icon size={36} />
                </div>
                <span className="line-clamp-2 text-[10px] leading-tight text-white drop-shadow">{app.title}</span>
              </button>
            );
          })}
        </div>

        {/* Windows */}
        {windows.map((w) => {
          const def = getAppDefinition(w.appId);
          return (
            <Window key={w.id} win={w}>
              {def.render()}
            </Window>
          );
        })}

        {snapPreview && (
          <div
            className="pointer-events-none absolute z-[9000] rounded border-2 border-blue-400 bg-blue-400/20"
            style={{ left: snapPreview.x, top: snapPreview.y, width: snapPreview.width, height: snapPreview.height }}
          />
        )}

        {startMenuOpen && <StartMenu />}
        {showPicker && simulation && <WorkloadPicker status={simulation} onStarted={closePicker} onContinue={closePicker} />}
        {endSessionOpen && <EndSessionDialog status={simulation} onClose={() => setEndSessionOpen(false)} />}
        {changePasswordOpen && <ChangePasswordDialog onClose={() => setChangePasswordOpen(false)} />}
        <Taskbar />
        <ToastHost />
        <RiskConfirmHost />
      </div>
    </OperatorProvider>
  );
}
