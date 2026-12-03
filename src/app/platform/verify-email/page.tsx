import { notFound } from "next/navigation";
import { springMode } from "@/lib/backend";
import PlatformShell from "@/components/platform/PlatformShell";
import { VerifyEmailForm } from "@/components/platform/PlatformAccountForms";

export const metadata = { title: "Confirm your email address" };

export default async function VerifyEmailPage({ searchParams }: { searchParams: Promise<{ token?: string }> }) {
  if (!springMode()) notFound();
  const { token } = await searchParams;
  return <PlatformShell>{token ? <VerifyEmailForm token={token} /> : <p className="text-sm">This link is incomplete. Open the link from the email again.</p>}</PlatformShell>;
}
