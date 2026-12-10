import { redirect } from "next/navigation";
import { getCurrentOperator } from "@/lib/auth";
import { accountListEnabled, signInAccounts } from "@/server/services/operatorService";
import LoginForm, { type SignInAccount } from "./LoginForm";
import IndependenceNotice from "@/components/shared/IndependenceNotice";
import { backendGet, springMode } from "@/lib/backend";
import GuestResumeButton from "@/components/platform/GuestResumeButton";
import { GUEST_NOTICE } from "@/lib/accountPolicy";

async function loadAccounts(): Promise<SignInAccount[] | null> {
  if (!springMode()) return accountListEnabled() ? await signInAccounts() : null;
  return (await backendGet<{ accounts: SignInAccount[] | null }>("/api/v1/sim/auth/accounts")).body?.accounts ?? null;
}

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ reason?: string }> }) {
  const operator = await getCurrentOperator();
  if (operator) redirect(operator.role === "EMPLOYEE" ? "/portal" : "/desktop");

  // Set by the portal when a session ends because of the account state (revoked, locked…).
  const { reason } = await searchParams;
  // Names, usernames and roles of active staff logins; never a password or hash.
  // Set MRTA_SHOW_ACCOUNT_LIST=false to hide the list.
  const accounts = await loadAccounts();
  // A guest demo never needs the demo administrator's password: it gets straight back in.
  const platform = springMode() ? await backendGet<{ guest?: boolean }>("/api/v1/auth/me") : null;
  const guest = platform?.status === 200 && !!platform.body?.guest;

  return (
    <div
      className="flex min-h-screen w-full items-center justify-center"
      style={{
        background:
          "linear-gradient(135deg, #0a3d62 0%, #0c2461 45%, #1e3799 100%)",
      }}
    >
      <div className="flex w-full flex-col items-center gap-3 py-8">
        {guest ? (
          <div className="flex w-full max-w-md flex-col gap-4 px-4">
            <section aria-label="Guest demo sign-in" className="rounded-lg bg-white/95 p-5 text-slate-800 shadow-2xl">
              <h1 className="text-lg font-semibold">Your guest demo</h1>
              <p className="mt-1 text-sm text-slate-600">
                You&apos;re signed out of the simulated organization. Continue as its administrator; no password needed. {GUEST_NOTICE}
              </p>
              <div className="mt-3">
                <GuestResumeButton />
              </div>
            </section>
            <LoginForm notice={reason?.slice(0, 200) ?? null} accounts={accounts} />
          </div>
        ) : (
          <LoginForm notice={reason?.slice(0, 200) ?? null} accounts={accounts} />
        )}
        <IndependenceNotice />
      </div>
      {springMode() && (
        <a href="/platform" className="fixed right-4 top-4 rounded bg-white/15 px-3 py-1.5 text-sm text-white hover:bg-white/25">
          Training platform
        </a>
      )}
    </div>
  );
}
