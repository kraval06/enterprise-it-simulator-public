import { redirect } from "next/navigation";
import { getCurrentOperator } from "@/lib/auth";
import Desktop from "@/components/desktop/Desktop";
import GuestDesktopNotice from "@/components/platform/GuestDesktopNotice";
import { backendGet, springMode } from "@/lib/backend";

export default async function DesktopPage({ searchParams }: { searchParams: Promise<{ start?: string }> }) {
  const operator = await getCurrentOperator();
  if (!operator) redirect("/login");
  if (operator.role === "EMPLOYEE") redirect("/portal");
  // ?start=1 is set by the login form: show the workload step right after sign-in.
  const { start } = await searchParams;
  // Spring backend: a guest demo gets a small reminder that it is temporary.
  const platform = springMode() ? await backendGet<{ guest?: boolean; expiresAt?: string | null }>("/api/v1/auth/me") : null;
  const guest = platform?.status === 200 && platform.body?.guest ? platform.body : null;

  return (
    <>
    {guest && <GuestDesktopNotice expiresAt={guest.expiresAt ?? null} />}
    <Desktop
      startRequested={start === "1"}
      operator={{
        id: operator.id,
        username: operator.username,
        displayName: operator.displayName,
        role: operator.role,
      }}
    />
    </>
  );
}
