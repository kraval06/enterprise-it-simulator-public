import { notFound, redirect } from "next/navigation";
import { backendGet, springMode } from "@/lib/backend";
import PlatformShell from "@/components/platform/PlatformShell";
import PlatformDashboard from "@/components/platform/PlatformDashboard";
import type { Environment, Me } from "@/components/platform/platformApi";

export const metadata = { title: "Training platform" };

export default async function PlatformPage() {
  if (!springMode()) notFound();
  const me = await backendGet<Me>("/api/v1/auth/me");
  if (me.status === 401 || !me.body) redirect("/platform/login");
  const envs = await backendGet<Environment[]>("/api/v1/environments");
  return (
    <PlatformShell wide>
      <PlatformDashboard me={me.body} initialEnvironments={envs.body ?? []} />
    </PlatformShell>
  );
}
