"use client";

import { useEffect, useState } from "react";
import { Search } from "lucide-react";

interface EmployeeOption {
  id: string;
  displayName: string;
  jobTitle: string;
  department: { name: string } | null;
}

export default function EmployeePicker({
  onSelect,
  placeholder = "Search employees by name…",
}: {
  onSelect: (employeeId: string, displayName: string) => void;
  placeholder?: string;
}) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<EmployeeOption[]>([]);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!query.trim()) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional reset when query clears
      setResults([]);
      return;
    }
    const t = setTimeout(async () => {
      const res = await fetch(`/api/employees?q=${encodeURIComponent(query)}`);
      const data = await res.json();
      if (res.ok) setResults(data.employees.slice(0, 8));
    }, 200);
    return () => clearTimeout(t);
  }, [query]);

  return (
    <div className="relative">
      <div className="flex h-8 items-center gap-2 rounded border border-slate-300 px-2">
        <Search size={13} className="text-slate-400" />
        <input
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          placeholder={placeholder}
          className="w-full text-xs outline-none"
        />
      </div>
      {open && results.length > 0 && (
        <div className="absolute z-50 mt-1 w-full rounded border border-slate-200 bg-white shadow-lg">
          {results.map((e) => (
            <button
              key={e.id}
              type="button"
              onClick={() => {
                onSelect(e.id, e.displayName);
                setQuery(e.displayName);
                setOpen(false);
              }}
              className="flex w-full flex-col items-start px-2 py-1.5 text-left text-xs hover:bg-blue-50"
            >
              <span className="font-medium text-slate-800">{e.displayName}</span>
              <span className="text-slate-500">
                {e.jobTitle} · {e.department?.name ?? "No department"}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
