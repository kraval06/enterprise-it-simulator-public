"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ShieldCheck, Loader2 } from "lucide-react";
import { org } from "@/lib/org";

export interface SignInAccount {
  username: string;
  displayName: string;
  role: "Administrator" | "Technician";
}

export default function LoginForm({ notice, accounts }: { notice: string | null; accounts: SignInAccount[] | null }) {
  const router = useRouter();
  const passwordRef = useRef<HTMLInputElement>(null);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, password }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? "Login failed");
        setLoading(false);
        return;
      }
      router.push(data.redirect ?? "/desktop?start=1");
      router.refresh();
    } catch {
      setError("Network error — is the server running?");
      setLoading(false);
    }
  }

  return (
    <div className="w-full max-w-sm rounded-xl bg-white/95 p-8 shadow-2xl backdrop-blur">
      <div className="mb-6 flex flex-col items-center gap-2">
        <div className="flex h-12 w-12 items-center justify-center rounded-full bg-blue-700 text-white">
          <ShieldCheck size={26} />
        </div>
        <h1 className="text-lg font-semibold text-slate-800">{org().name}</h1>
        <p className="text-xs text-slate-500">{org().adDomain} — sign in with your {org().shortName} account</p>
      </div>
      {notice && !error && <p className="mb-3 rounded bg-amber-50 px-3 py-2 text-xs text-amber-800">{notice}</p>}
      <form onSubmit={handleSubmit} className="flex flex-col gap-3">
        <div>
          <label className="mb-1 block text-xs font-medium text-slate-600">Username</label>
          <input
            autoFocus
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            className="w-full rounded border border-slate-300 px-3 py-2 text-sm outline-none focus:border-blue-600 focus:ring-1 focus:ring-blue-600"
            placeholder="e.g. jsmith"
          />
        </div>
        <div>
          <label className="mb-1 block text-xs font-medium text-slate-600">Password</label>
          <input
            ref={passwordRef}
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className="w-full rounded border border-slate-300 px-3 py-2 text-sm outline-none focus:border-blue-600 focus:ring-1 focus:ring-blue-600"
            placeholder="••••••••"
          />
        </div>
        {error && <p className="rounded bg-red-50 px-3 py-2 text-xs text-red-700">{error}</p>}
        <button
          type="submit"
          disabled={loading}
          className="mt-2 flex items-center justify-center gap-2 rounded bg-blue-700 py-2 text-sm font-medium text-white transition hover:bg-blue-800 disabled:opacity-60"
        >
          {loading && <Loader2 size={14} className="animate-spin" />}
          Sign in
        </button>
      </form>
      {accounts && accounts.length > 0 && (
        <div className="mt-5 rounded border border-slate-200 bg-slate-50 px-3 py-2 text-[11px] leading-relaxed text-slate-500" data-testid="available-accounts">
          <p className="mb-1 font-medium text-slate-600">Available Accounts</p>
          <ul className="flex flex-col">
            {accounts.map((a) => (
              <li key={a.username}>
                {/* Fills in the username only; signing in still needs the password. */}
                <button
                  type="button"
                  onClick={() => {
                    setUsername(a.username);
                    setError(null);
                    passwordRef.current?.focus();
                  }}
                  className="flex w-full items-baseline justify-between gap-2 rounded px-1 py-0.5 text-left hover:bg-blue-50"
                  title={`Use ${a.username}`}
                >
                  <span className="truncate">
                    <span className="text-slate-700">{a.displayName}</span> <span className="font-mono">{a.username}</span>
                  </span>
                  <span className={a.role === "Administrator" ? "shrink-0 text-blue-700" : "shrink-0 text-slate-500"}>{a.role}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
