"use client";

import { useState } from "react";
import { Loader2, PlayCircle } from "lucide-react";
import { api, ApiError, hardNavigate } from "./platformApi";
import { GUEST_NOTICE } from "@/lib/accountPolicy";

/** SHA-256 of text has at least `bits` leading zero bits. */
function leadingZeroBits(hash: Uint8Array, bits: number) {
  for (let i = 0; i < bits; i++) {
    if (hash[i >> 3] & (0x80 >> (i & 7))) return false;
  }
  return true;
}

/**
 * The proof of work the server asks for before creating a demo (GuestChallenges.java): a nonce such that
 * SHA-256(challenge + ":" + nonce) starts with `difficulty` zero bits. About a second in a browser.
 */
async function solve(challenge: string, difficulty: number): Promise<string> {
  const enc = new TextEncoder();
  for (let n = 0; ; n++) {
    const s = n.toString(36);
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(`${challenge}:${s}`)));
    if (leadingZeroBits(hash, difficulty)) return s;
  }
}

/**
 * "Try Guest Demo": creates a temporary, private guest account and environment and opens the simulator in it. Every
 * click is a new, separate demo; nothing is shared with anyone.
 */
export default function GuestDemoButton() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function start() {
    setBusy(true);
    setError(null);
    try {
      const ch = await api<{ challenge: string; difficulty: number }>("/guest/challenge", { method: "POST" });
      const solution = await solve(ch.challenge, ch.difficulty);
      const r = await api<{ redirect: string }>("/guest/start", { method: "POST", body: { challenge: ch.challenge, solution } });
      hardNavigate(r.redirect || "/desktop");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "The guest demo couldn't start. Please try again.");
      setBusy(false);
    }
  }

  return (
    <div className="space-y-2 rounded-lg border border-[#1e3799]/30 bg-[#1e3799]/5 p-3">
      <button
        type="button"
        onClick={start}
        disabled={busy}
        className="flex w-full items-center justify-center gap-2 rounded border border-[#1e3799] bg-white py-2 text-sm font-semibold text-[#1e3799] hover:bg-[#1e3799]/10 disabled:opacity-60"
      >
        {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <PlayCircle className="h-4 w-4" />}
        {busy ? "Preparing your private demo…" : "Try Guest Demo"}
      </button>
      <p className="text-xs text-slate-600">
        No account needed: you get your own private copy of the simulated organization. {GUEST_NOTICE}
      </p>
      {error && <p role="alert" className="rounded bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
    </div>
  );
}
