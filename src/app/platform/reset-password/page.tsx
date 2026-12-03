import { notFound } from "next/navigation";
import { springMode } from "@/lib/backend";
import PlatformShell from "@/components/platform/PlatformShell";
import { ResetPasswordForm } from "@/components/platform/PlatformAccountForms";

export const metadata = { title: "Choose a new password" };

export default async function ResetPasswordPage({ searchParams }: { searchParams: Promise<{ token?: string }> }) {
  if (!springMode()) notFound();
  const { token } = await searchParams;
  return <PlatformShell>{token ? <ResetPasswordForm token={token} /> : <p className="text-sm">This link is incomplete. Open the link from the email again.</p>}</PlatformShell>;
}
