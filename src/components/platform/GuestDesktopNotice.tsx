"use client";

import { useState } from "react";
import { X } from "lucide-react";
import { GUEST_NOTICE } from "@/lib/accountPolicy";

/** A small, dismissible reminder on the simulator desktop that this is a temporary guest demo. */
export default function GuestDesktopNotice({ expiresAt }: { expiresAt: string | null }) {
  const [open, setOpen] = useState(true);
  if (!open) return null;
  return (
    <div
      role="status"
      aria-label="Guest demo notice"
      className="pointer-events-auto fixed left-1/2 top-2 z-[9999] flex max-w-[90vw] -translate-x-1/2 items-center gap-3 rounded-full border border-amber-300 bg-amber-50/95 px-4 py-1.5 text-xs text-amber-950 shadow-lg"
    >
      <span className="rounded bg-amber-200 px-1.5 font-semibold">GUEST DEMO</span>
      <span>
        {GUEST_NOTICE}
        {expiresAt && <> This one ends {new Date(expiresAt).toLocaleString()}.</>}
      </span>
      <a className="whitespace-nowrap font-semibold text-[#1e3799] underline" href="/platform">Demo options</a>
      <button aria-label="Hide this notice" className="rounded-full p-0.5 hover:bg-amber-200" onClick={() => setOpen(false)}>
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}
