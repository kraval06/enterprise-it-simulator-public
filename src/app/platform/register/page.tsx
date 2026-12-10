import { notFound, redirect } from "next/navigation";
import { backendGet, devMailHelp, springMode } from "@/lib/backend";
import PlatformShell from "@/components/platform/PlatformShell";
import PlatformAuthForm from "@/components/platform/PlatformAuthForm";

export default async function PlatformRegisterPage() {
  if (!springMode()) notFound();
  // Signed in already: go to the dashboard. A guest may still sign in or register (it replaces the demo session).
  const me = await backendGet<{ guest?: boolean }>("/api/v1/auth/me");
  if (me.status === 200 && !me.body?.guest) redirect("/platform");
  return (
    <PlatformShell>
      <PlatformAuthForm mode="register" devMail={await devMailHelp()} />
    </PlatformShell>
  );
}
