"use client";

import { useState } from "react";
import { Loader2, Play } from "lucide-react";
import { api, ApiError, hardNavigate } from "./platformApi";

/**
 * A guest demo's way (back) into its own simulator as the demo's administrator: no password to know or type
 * (POST /api/v1/guest/resume-simulator acts only on the guest's own environment).
 */
export default function GuestResumeButton({ label = "Continue as the demo administrator", className }: { label?: string; className?: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="space-y-2">
      <button
        type="button"
        disabled={busy}
        className={className ?? "flex w-full items-center justify-center gap-2 rounded bg-[#1e3799] px-3 py-2 text-sm font-semibold text-white hover:bg-[#0c2461] disabled:opacity-60"}
        onClick={async () => {
          setBusy(true);
          setError(null);
          try {
            const r = await api<{ redirect: string }>("/guest/resume-simulator", { method: "POST" });
            hardNavigate(r.redirect || "/desktop");
          } catch (err) {
            setError(err instanceof ApiError ? err.message : "Something went wrong. Try again.");
            setBusy(false);
          }
        }}
      >
        {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />} {label}
      </button>
      {error && <p role="alert" className="rounded bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
    </div>
  );
}
