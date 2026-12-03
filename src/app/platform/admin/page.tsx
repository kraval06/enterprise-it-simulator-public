import { notFound, redirect } from "next/navigation";
import { backendGet, springMode } from "@/lib/backend";
import PlatformShell from "@/components/platform/PlatformShell";
import PlatformAdmin from "@/components/platform/PlatformAdmin";
import type { AdminAccount, AdminOverview, Me } from "@/components/platform/platformApi";

export const metadata = { title: "Platform administration" };

export default async function PlatformAdminPage() {
  if (!springMode()) notFound();
  const me = await backendGet<Me>("/api/v1/auth/me");
  if (me.status === 401 || !me.body) redirect("/platform/login");
  // The backend decides (403 for anyone who isn't a Platform Administrator); the page just follows.
  const [accounts, overview] = await Promise.all([backendGet<AdminAccount[]>("/api/v1/admin/accounts"), backendGet<AdminOverview>("/api/v1/admin/overview")]);
  if (!accounts.body || !overview.body) notFound();
  return (
    <PlatformShell wide>
      <PlatformAdmin me={me.body} initialAccounts={accounts.body} overview={overview.body} />
    </PlatformShell>
  );
}
