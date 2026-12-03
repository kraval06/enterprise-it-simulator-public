"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { AlertTriangle, Loader2, RotateCcw } from "lucide-react";
import { useToastStore } from "@/store/toastStore";

export default function OrgResetPanel() {
  const [busy, setBusy] = useState(false);
  const push = useToastStore((s) => s.push);
  const router = useRouter();

  async function reset() {
    if (
      !confirm(
        "Reset the ENTIRE fictional organization to factory defaults? This wipes every employee, device, ticket, and operator account (including yours) and reseeds from scratch. You will be signed out immediately afterward. This cannot be undone."
      )
    ) {
      return;
    }
    setBusy(true);
    const res = await fetch("/api/admin/reset-organization", { method: "POST" });
    setBusy(false);
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      push("error", data.error ?? "Reset failed");
      return;
    }
    push("success", "Organization reset. Signing you out…");
    setTimeout(() => {
      router.push("/login");
      router.refresh();
    }, 1200);
  }

  return (
    <div className="p-4">
      <div className="max-w-md rounded border border-red-200 bg-red-50 p-4">
        <p className="mb-2 flex items-center gap-2 text-sm font-semibold text-red-800">
          <AlertTriangle size={16} /> Reset Entire Organization
        </p>
        <p className="mb-3 text-xs text-red-700">
          Wipes every employee, asset, device, ticket, knowledge base article, GPO, operator account, and audit log
          entry, then reseeds the full fictional organization from scratch — identical to running{" "}
          <code className="rounded bg-white px-1">npm run db:seed</code>. This signs out every operator, including
          you, because the Operator/Session tables are part of what gets reset.
        </p>
        <button onClick={reset} disabled={busy} className="flex items-center gap-1.5 rounded bg-red-600 px-3 py-2 text-xs font-medium text-white hover:bg-red-700 disabled:opacity-60">
          {busy ? <Loader2 size={13} className="animate-spin" /> : <RotateCcw size={13} />}
          {busy ? "Resetting — this takes a few seconds…" : "Reset organization"}
        </button>
      </div>

      <div className="mt-4 max-w-md rounded border border-slate-200 bg-slate-50 p-3 text-xs text-slate-600">
        <p className="mb-1 font-medium text-slate-700">Looking for runtime fault injection instead?</p>
        <p>
          Simulating a network/server outage lives in <span className="font-medium">Network Administration</span>{" "}
          (toggle any resource offline). Breaking a printer lives in{" "}
          <span className="font-medium">Printer Management</span>. Those don&rsquo;t require a full organization
          reset — only this does.
        </p>
      </div>
    </div>
  );
}
