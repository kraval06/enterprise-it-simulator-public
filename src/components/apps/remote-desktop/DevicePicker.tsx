"use client";

import { useEffect, useState } from "react";
import { Search, Monitor } from "lucide-react";
import { srv } from "@/lib/org";

interface DeviceOption {
  id: string;
  hostname: string;
  complianceStatus: string;
  onlineStatus: string;
  assignedEmployee: { id: string; displayName: string } | null;
}

export default function DevicePicker({ onConnect }: { onConnect: (deviceId: string, hostname: string) => void }) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<DeviceOption[]>([]);

  useEffect(() => {
    if (!query.trim()) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional reset when query clears
      setResults([]);
      return;
    }
    const t = setTimeout(async () => {
      const res = await fetch(`/api/devices?q=${encodeURIComponent(query)}`);
      const data = await res.json();
      if (res.ok) setResults(data.devices.slice(0, 10));
    }, 200);
    return () => clearTimeout(t);
  }, [query]);

  return (
    <div className="flex h-full items-center justify-center">
      <div className="w-96 rounded-lg border border-slate-200 bg-slate-50 p-6 shadow-sm">
        <div className="mb-4 flex flex-col items-center gap-2">
          <Monitor size={32} className="text-slate-500" />
          <h2 className="text-sm font-semibold text-slate-800">Remote Desktop Connection</h2>
          <p className="text-center text-xs text-slate-500">
            Enter a computer name to start a remote support session on that employee&rsquo;s workstation.
          </p>
        </div>
        <div className="relative">
          <div className="flex h-9 items-center gap-2 rounded border border-slate-300 bg-white px-2">
            <Search size={14} className="text-slate-400" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={`Computer name (e.g. ${srv("LT0042")})`}
              className="w-full text-xs outline-none"
              autoFocus
            />
          </div>
          {results.length > 0 && (
            <div className="absolute z-50 mt-1 w-full rounded border border-slate-200 bg-white shadow-lg">
              {results.map((d) => (
                <button
                  key={d.id}
                  onClick={() => onConnect(d.id, d.hostname)}
                  className="flex w-full items-center justify-between px-3 py-2 text-left text-xs hover:bg-blue-50"
                >
                  <div>
                    <p className="font-mono font-medium text-slate-800">{d.hostname}</p>
                    <p className="text-slate-500">{d.assignedEmployee?.displayName ?? "Unassigned"}</p>
                  </div>
                  <span className={d.onlineStatus === "ONLINE" ? "text-emerald-600" : "text-slate-400"}>{d.onlineStatus}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
