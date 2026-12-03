"use client";

import { useState } from "react";
import PasswordRequirements from "@/components/shared/PasswordRequirements";
import { checkPassword } from "@/lib/passwordPolicy";
import { KeyRound, Loader2, X } from "lucide-react";
import { useOperator } from "@/components/desktop/OperatorContext";
import { useToastStore } from "@/store/toastStore";

/** Start menu > Password: the signed-in operator's own simulator password. */
export default function ChangePasswordDialog({ onClose }: { onClose: () => void }) {
  const operator = useOperator();
  const push = useToastStore((s) => s.push);
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mismatch = next.length > 0 && confirm.length > 0 && next !== confirm;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const res = await fetch("/api/auth/password", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ currentPassword: current, newPassword: next }) });
    const data = await res.json().catch(() => ({}));
    setBusy(false);
    if (!res.ok) {
      setError(data.error ?? "Couldn't change your password.");
      return;
    }
    push("success", "Password changed.");
    onClose();
  }

  return (
    <div className="fixed inset-0 z-[9000] flex items-center justify-center bg-black/40 p-4" onMouseDown={(e) => e.stopPropagation()}>
      <form onSubmit={submit} role="dialog" aria-label="Change your password" data-testid="change-password-dialog" className="w-full max-w-sm rounded-lg bg-white p-5 text-slate-800 shadow-2xl">
        <div className="mb-3 flex items-center gap-2">
          <KeyRound size={16} className="text-blue-700" />
          <h2 className="text-sm font-semibold">Change your password</h2>
          <button type="button" onClick={onClose} aria-label="Close" className="ml-auto rounded p-1 hover:bg-slate-100">
            <X size={14} />
          </button>
        </div>
        <p className="mb-3 text-xs text-slate-500">This changes the password {operator.username} uses to sign in to the simulator. Your other signed-in sessions are signed out.</p>
        <div className="grid gap-2 text-xs">
          <input type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} placeholder="Current password" aria-label="Current password" className="h-8 rounded border border-slate-300 px-2" />
          <input type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} placeholder="New password" aria-label="New password" className="h-8 rounded border border-slate-300 px-2" />
          <input type="password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} placeholder="Confirm new password" aria-label="Confirm new password" className="h-8 rounded border border-slate-300 px-2" />
          <PasswordRequirements password={next} />
          {mismatch && <p className="text-red-600">The passwords don&rsquo;t match.</p>}
          {error && <p role="alert" className="text-red-600">{error}</p>}
        </div>
        <div className="mt-4 flex justify-end gap-2 text-xs">
          <button type="button" onClick={onClose} className="rounded border border-slate-300 px-3 py-1.5 hover:bg-slate-50">
            Cancel
          </button>
          <button type="submit" disabled={!current || !checkPassword(next).ok || next !== confirm || busy} className="flex items-center gap-1.5 rounded bg-blue-700 px-3 py-1.5 text-white disabled:opacity-50">
            {busy && <Loader2 size={12} className="animate-spin" />} Change password
          </button>
        </div>
      </form>
    </div>
  );
}
