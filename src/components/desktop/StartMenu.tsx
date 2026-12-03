"use client";

import { useMemo, useRef, useState, useEffect } from "react";
import { APP_REGISTRY, launchApp } from "@/components/desktop/appRegistry";
import { searchApps } from "@/components/desktop/appSearch";
import { useOperator } from "@/components/desktop/OperatorContext";
import { useRouter } from "next/navigation";
import { LogOut, Lock, Search, SearchX, Flag, KeyRound } from "lucide-react";
import { useSessionUiStore } from "@/store/sessionUiStore";
import { useWindowStore } from "@/store/windowStore";

export default function StartMenu() {
  const operator = useOperator();
  const router = useRouter();
  // Local state, so the query resets every time the Start menu is reopened (it
  // unmounts when closed).
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const results = useMemo(() => searchApps(APP_REGISTRY, query), [query]);
  const openEndSession = useSessionUiStore((s) => s.setEndSessionOpen);
  const openChangePassword = useSessionUiStore((s) => s.setChangePasswordOpen);
  const setStartMenu = useWindowStore((s) => s.setStartMenu);
  const searching = query.trim().length > 0;

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  async function handleLogout() {
    await fetch("/api/auth/logout", { method: "POST" });
    router.push("/login");
    router.refresh();
  }

  function onSearchKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (!searching || results.length === 0) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIndex((i) => (i + 1) % results.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIndex((i) => (i - 1 + results.length) % results.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      launchApp(results[Math.min(activeIndex, results.length - 1)].id);
    }
  }

  return (
    // Stop mousedown here: the desktop root closes the Start menu on mousedown, which
    // previously unmounted the menu before an item's click could fire.
    <div
      className="absolute bottom-14 left-1/2 z-[9000] w-[520px] max-w-[calc(100vw-32px)] -translate-x-1/2 rounded-xl border border-slate-300 bg-white/95 p-4 shadow-2xl backdrop-blur"
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div className="mb-3 flex h-9 items-center gap-2 rounded-full border border-slate-300 bg-white px-3 focus-within:border-blue-600">
        <Search size={14} className="text-slate-400" />
        <input
          ref={inputRef}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setActiveIndex(0);
          }}
          onKeyDown={onSearchKeyDown}
          placeholder="Search for apps (try “aduc”, “tickets”, “devices”)"
          aria-label="Search apps"
          role="combobox"
          aria-expanded={searching}
          aria-controls="start-search-results"
          aria-activedescendant={searching && results[activeIndex] ? `start-result-${results[activeIndex].id}` : undefined}
          className="w-full bg-transparent text-xs outline-none placeholder:text-slate-400"
        />
      </div>

      {searching ? (
        <div>
          <p className="mb-2 text-xs font-medium uppercase tracking-wide text-slate-400">Best matches</p>
          {results.length === 0 ? (
            <div className="flex flex-col items-center gap-1 py-8 text-center text-slate-500">
              <SearchX size={22} className="text-slate-300" />
              <p className="text-xs font-medium">No apps match “{query.trim()}”</p>
              <p className="text-[11px] text-slate-400">Try an app name or alias such as “AD”, “Intune”, “KB”, or “printers”.</p>
            </div>
          ) : (
            <ul id="start-search-results" role="listbox" className="max-h-80 space-y-0.5 overflow-auto">
              {results.map((app, i) => {
                const Icon = app.icon;
                const active = i === activeIndex;
                return (
                  <li key={app.id} id={`start-result-${app.id}`} role="option" aria-selected={active}>
                    <button
                      onClick={() => launchApp(app.id)}
                      onMouseEnter={() => setActiveIndex(i)}
                      className={`flex w-full items-center gap-3 rounded-lg px-2 py-1.5 text-left ${active ? "bg-blue-50 ring-1 ring-blue-200" : "hover:bg-slate-100"}`}
                    >
                      <div className="flex h-8 w-8 shrink-0 items-center justify-center">
                        <Icon size={24} />
                      </div>
                      <div className="min-w-0">
                        <p className="truncate text-xs font-medium text-slate-800">{app.title}</p>
                        <p className="text-[10px] text-slate-400">App</p>
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      ) : (
        <>
          <div className="mb-3 flex items-center justify-between">
            <p className="text-xs font-medium uppercase tracking-wide text-slate-400">Pinned</p>
          </div>
          <div className="grid grid-cols-4 gap-3">
            {APP_REGISTRY.map((app) => {
              const Icon = app.icon;
              return (
                <button
                  key={app.id}
                  onClick={() => launchApp(app.id)}
                  className="flex flex-col items-center gap-1 rounded-lg p-2 text-center hover:bg-slate-100"
                >
                  <div className="flex h-10 w-10 items-center justify-center">
                    <Icon size={32} />
                  </div>
                  <span className="text-[11px] leading-tight text-slate-700">{app.title}</span>
                </button>
              );
            })}
          </div>
        </>
      )}

      <div className="mt-4 flex items-center justify-between border-t border-slate-200 pt-3">
        <div className="flex items-center gap-2">
          <div className="flex h-8 w-8 items-center justify-center rounded-full bg-blue-700 text-xs font-semibold text-white">
            {operator.displayName
              .split(" ")
              .map((p) => p[0])
              .join("")
              .slice(0, 2)}
          </div>
          <div>
            <p className="text-xs font-medium text-slate-700">{operator.displayName}</p>
            <p className="flex items-center gap-1 text-[10px] text-slate-500">
              <Lock size={9} /> {operator.role === "ADMIN" ? "Administrator" : "Technician (limited)"} · {operator.username}
            </p>
          </div>
        </div>
        {/* End Session (finish the simulation, score it, show the summary) sits
            immediately left of Sign out (just end authentication). */}
        <div className="flex items-center gap-1">
          <button
            onClick={() => {
              setStartMenu(false);
              openChangePassword(true);
            }}
            className="flex items-center gap-1 rounded px-2 py-1 text-xs text-slate-600 hover:bg-slate-100"
            title="Change the password you use to sign in to the simulator"
          >
            <KeyRound size={13} /> Password
          </button>
          <button
            onClick={() => {
              setStartMenu(false);
              openEndSession(true);
            }}
            className="flex items-center gap-1 rounded border border-amber-300 bg-amber-50 px-2 py-1 text-xs font-medium text-amber-800 hover:bg-amber-100"
            title="Finish this help desk simulation and see your results"
          >
            <Flag size={13} /> End Session
          </button>
          <button
            onClick={handleLogout}
            className="flex items-center gap-1 rounded px-2 py-1 text-xs text-slate-600 hover:bg-slate-100"
            title="Sign out — the simulation keeps running"
          >
            <LogOut size={13} /> Sign out
          </button>
        </div>
      </div>
    </div>
  );
}
