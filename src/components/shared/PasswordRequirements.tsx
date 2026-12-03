"use client";

import { Check, X } from "lucide-react";
import { checkPassword } from "@/lib/passwordPolicy";

/** Live checklist of the shared password policy (src/lib/passwordPolicy.ts). */
export default function PasswordRequirements({ password, className = "" }: { password: string; className?: string }) {
  const { results } = checkPassword(password);
  return (
    <ul aria-label="Password requirements" data-testid="password-requirements" className={`grid gap-0.5 text-[11px] ${className}`}>
      {results.map((r) => (
        <li key={r.id} data-met={r.met} className={`flex items-center gap-1.5 ${r.met ? "text-emerald-700" : password ? "text-red-600" : "text-slate-500"}`}>
          {r.met ? <Check size={11} aria-hidden /> : <X size={11} aria-hidden />}
          <span>
            {r.label}
            <span className="sr-only">{r.met ? " (met)" : " (not met)"}</span>
          </span>
        </li>
      ))}
    </ul>
  );
}
