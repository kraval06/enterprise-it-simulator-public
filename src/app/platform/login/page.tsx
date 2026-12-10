import { notFound, redirect } from "next/navigation";
import { backendGet, devMailHelp, springMode } from "@/lib/backend";
import PlatformShell from "@/components/platform/PlatformShell";
import PlatformAuthForm from "@/components/platform/PlatformAuthForm";

const NOTICES: Record<string, string> = {
  deleted: "Your account and its environments were deleted.",
  reset: "Your password was changed. Sign in with the new one.",
  verified: "Your email address is confirmed. Sign in to continue.",
  demoEnded: "Your guest demo was ended and its data deleted.",
};

export default async function PlatformLoginPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  if (!springMode()) notFound();
  // Signed in already: go to the dashboard. A guest may still sign in or register (it replaces the demo session).
  const me = await backendGet<{ guest?: boolean }>("/api/v1/auth/me");
  if (me.status === 200 && !me.body?.guest) redirect("/platform");
  const params = await searchParams;
  const notice = Object.keys(NOTICES).find((k) => params[k] === "1");
  return (
    <PlatformShell>
      <PlatformAuthForm mode="login" notice={notice ? NOTICES[notice] : undefined} devMail={await devMailHelp()} />
    </PlatformShell>
  );
}
