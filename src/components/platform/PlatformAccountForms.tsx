"use client";

import { useState } from "react";
import Link from "next/link";
import { Loader2 } from "lucide-react";
import { api, ApiError, hardNavigate } from "./platformApi";
import DevMailShortcut from "./DevMailShortcut";
import type { DevMailHelp } from "@/lib/backend";

const input = "w-full rounded border border-slate-300 px-3 py-2 text-sm focus:border-[#1e3799] focus:outline-none";
const submit = "flex w-full items-center justify-center gap-2 rounded bg-[#1e3799] py-2 text-sm font-semibold text-white hover:bg-[#0c2461] disabled:opacity-60";
const MIN = 12;

function message(err: unknown) {
  return err instanceof ApiError ? err.message : "Something went wrong. Try again.";
}

/** "Forgot password": asks for a reset link. The answer never says whether the address has an account. */
export function ForgotPasswordForm({ devMail = null }: { devMail?: DevMailHelp | null }) {
  const [email, setEmail] = useState("");
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (sent) {
    return (
      <div className="space-y-3" role="status">
        <h1 className="text-xl font-semibold">Check your email</h1>
        <p className="text-sm text-slate-600">
          If <strong>{email}</strong> has an account, a link to choose a new password is on its way. It works once and expires in 1 hour.
        </p>
        <DevMailShortcut help={devMail} email={email} kind="reset" />
        <p className="text-sm"><Link className="text-[#1e3799] underline" href="/platform/login">Back to sign-in</Link></p>
      </div>
    );
  }
  return (
    <form
      className="space-y-4"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError(null);
        try {
          await api("/auth/password-reset/request", { method: "POST", body: { email } });
          setSent(true);
        } catch (err) {
          setError(message(err));
        } finally {
          setBusy(false);
        }
      }}
    >
      <h1 className="text-xl font-semibold">Forgot your password?</h1>
      <p className="text-sm text-slate-600">Enter the email address of your training account and we&apos;ll send you a link to choose a new password.</p>
      <label className="block text-sm">
        Email
        <input className={input} type="email" required value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" />
      </label>
      {error && <p role="alert" className="rounded bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
      <button className={submit} disabled={busy}>{busy && <Loader2 className="h-4 w-4 animate-spin" />} Send reset link</button>
      <p className="text-center text-sm"><Link className="text-[#1e3799] underline" href="/platform/login">Back to sign-in</Link></p>
    </form>
  );
}

/** Choosing a new password from the link in the reset mail. */
export function ResetPasswordForm({ token }: { token: string }) {
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const short = password.length > 0 && password.length < MIN;
  return (
    <form
      className="space-y-4"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError(null);
        try {
          await api("/auth/password-reset/confirm", { method: "POST", body: { token, newPassword: password } });
          hardNavigate("/platform/login?reset=1");
        } catch (err) {
          setError(message(err));
          setBusy(false);
        }
      }}
    >
      <h1 className="text-xl font-semibold">Choose a new password</h1>
      <p className="text-sm text-slate-600">Every browser signed in to your account will be signed out.</p>
      <label className="block text-sm">
        New password
        <input className={input} type="password" aria-label="New password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" required />
      </label>
      <label className="block text-sm">
        Confirm new password
        <input className={input} type="password" aria-label="Confirm new password" value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="new-password" required />
      </label>
      <p className="text-xs text-slate-500">{short ? `At least ${MIN} characters.` : confirm && confirm !== password ? "The passwords don't match." : `At least ${MIN} characters.`}</p>
      {error && (
        <p role="alert" className="rounded bg-red-50 px-3 py-2 text-sm text-red-700">
          {error} {/expired|invalid/i.test(error) && <Link className="underline" href="/platform/forgot-password">Ask for a new link</Link>}
        </p>
      )}
      <button className={submit} disabled={busy || !password || short || confirm !== password}>{busy && <Loader2 className="h-4 w-4 animate-spin" />} Set new password</button>
    </form>
  );
}

/**
 * Confirming the address from the verification mail. A button rather than on page load: mail scanners that open links
 * would otherwise use the link up.
 */
export function VerifyEmailForm({ token }: { token: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="space-y-4">
      <h1 className="text-xl font-semibold">Confirm your email address</h1>
      {error && <p role="alert" className="rounded bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
      <button
        className={submit}
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setError(null);
          try {
            await api("/auth/verify-email", { method: "POST", body: { token } });
            hardNavigate("/platform/login?verified=1");
          } catch (err) {
            setError(message(err));
            setBusy(false);
          }
        }}
      >
        {busy && <Loader2 className="h-4 w-4 animate-spin" />} Confirm my address
      </button>
      <p className="text-center text-sm"><Link className="text-[#1e3799] underline" href="/platform/login">Sign in</Link></p>
    </div>
  );
}
