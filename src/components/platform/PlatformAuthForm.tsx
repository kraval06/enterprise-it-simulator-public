"use client";

import { useState } from "react";
import Link from "next/link";
import { Loader2 } from "lucide-react";
import { api, ApiError, hardNavigate, type Environment, type Me } from "./platformApi";
import GuestDemoButton from "./GuestDemoButton";
import RetentionNotice from "./RetentionNotice";
import DevMailShortcut from "./DevMailShortcut";
import type { DevMailHelp } from "@/lib/backend";

/** Platform sign-in / registration. Not the simulated organization's login (that is /login). */
export default function PlatformAuthForm({ mode, notice, devMail = null }: { mode: "login" | "register"; notice?: string; devMail?: DevMailHelp | null }) {
  const [email, setEmail] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** The account exists but must confirm its address first (registration, or a sign-in refused for that reason). */
  const [checkEmail, setCheckEmail] = useState(false);
  const [resent, setResent] = useState(false);

  async function resend() {
    setError(null);
    try {
      await api("/auth/verify-email/resend", { method: "POST", body: { email } });
      setResent(true);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Something went wrong. Try again.");
    }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      if (mode === "register") {
        const r = await api<{ account: Me; environment: Environment; verificationRequired: boolean }>("/auth/register", { method: "POST", body: { email, displayName, password } });
        if (r.verificationRequired) {
          setCheckEmail(true);
          setBusy(false);
          return;
        }
      } else {
        await api<Me>("/auth/login", { method: "POST", body: { email, password } });
      }
      hardNavigate("/platform");
    } catch (err) {
      if (err instanceof ApiError && err.code === "email_not_verified") setCheckEmail(true);
      setError(err instanceof ApiError ? err.message : "Something went wrong. Try again.");
      setBusy(false);
    }
  }

  if (checkEmail && mode === "register") {
    return (
      <div className="space-y-3" role="status">
        <h1 className="text-xl font-semibold">Check your email</h1>
        <p className="text-sm text-slate-600">
          We sent a confirmation link to <strong>{email}</strong>. Open it, then sign in. Your environment is being prepared meanwhile.
        </p>
        {resent ? <p className="text-sm text-emerald-800">A new link was sent.</p> : (
          <button className="text-sm text-[#1e3799] underline" onClick={resend}>Send the link again</button>
        )}
        {error && <p className="rounded bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
        <DevMailShortcut help={devMail} email={email} kind="verify" />
        <p className="text-sm"><Link className="text-[#1e3799] underline" href="/platform/login">Go to sign-in</Link></p>
      </div>
    );
  }

  const input = "w-full rounded border border-slate-300 px-3 py-2 text-sm focus:border-[#1e3799] focus:outline-none";
  return (
    <form onSubmit={submit} className="space-y-4">
      <h1 className="text-xl font-semibold">{mode === "register" ? "Create your training account" : "Sign in to the training platform"}</h1>
      <p className="text-sm text-slate-600">
        {mode === "register"
          ? "You get your own private, simulated IT organization. Nothing you do there affects anyone else."
          : "Your platform account owns your training environment. You sign in to the simulated organization separately."}
      </p>
      {mode === "register" && (
        <label className="block text-sm">
          Your name
          <input className={input} value={displayName} onChange={(e) => setDisplayName(e.target.value)} required maxLength={80} autoComplete="name" />
        </label>
      )}
      <label className="block text-sm">
        Email
        <input className={input} type="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoComplete="email" />
      </label>
      <label className="block text-sm">
        Password
        <input
          className={input}
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          required
          minLength={mode === "register" ? 12 : undefined}
          autoComplete={mode === "register" ? "new-password" : "current-password"}
        />
        {mode === "register" && <span className="text-xs text-slate-500">At least 12 characters.</span>}
      </label>
      <RetentionNotice />
      {notice && !error && <p role="status" className="rounded bg-emerald-50 px-3 py-2 text-sm text-emerald-800">{notice}</p>}
      {error && <p role="alert" className="rounded bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
      {checkEmail && mode === "login" && (
        <p className="text-sm">
          {resent ? <span className="text-emerald-800">A new confirmation link was sent.</span> : (
            <button type="button" className="text-[#1e3799] underline" onClick={resend}>Send a new confirmation link</button>
          )}
        </p>
      )}
      {checkEmail && mode === "login" && <DevMailShortcut help={devMail} email={email} kind="verify" />}
      <button disabled={busy} className="flex w-full items-center justify-center gap-2 rounded bg-[#1e3799] py-2 text-sm font-semibold text-white hover:bg-[#0c2461] disabled:opacity-60">
        {busy && <Loader2 className="h-4 w-4 animate-spin" />}
        {mode === "register" ? "Create account and environment" : "Sign in"}
      </button>
      <p className="text-center text-sm text-slate-600">
        {mode === "register" ? (
          <>Already registered? <Link className="text-[#1e3799] underline" href="/platform/login">Sign in</Link></>
        ) : (
          <>
            New here? <Link className="text-[#1e3799] underline" href="/platform/register">Create an account</Link>
            {" · "}
            <Link className="text-[#1e3799] underline" href="/platform/forgot-password">Forgot your password?</Link>
          </>
        )}
      </p>
      <div className="flex items-center gap-3 text-xs uppercase tracking-wide text-slate-400" aria-hidden>
        <span className="h-px flex-1 bg-slate-200" /> or <span className="h-px flex-1 bg-slate-200" />
      </div>
      <GuestDemoButton />
    </form>
  );
}
