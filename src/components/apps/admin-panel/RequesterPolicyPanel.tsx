"use client";

import { useEffect, useState } from "react";

/** Explains who can be a simulated requester. The rule is fixed; there's nothing to toggle. */
export default function RequesterPolicyPanel() {
  const [rule, setRule] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    fetch("/api/admin/requester-policy").then((r) => (r.ok ? r.json() : null)).then((d) => alive && d && setRule(d.rule)).catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);
  if (!rule) return null;
  return (
    <div className="border-b border-slate-200 p-4 text-xs" data-testid="requester-policy">
      <p className="font-medium text-slate-700">Who raises generated tickets</p>
      <p className="text-slate-500">{rule}</p>
    </div>
  );
}
