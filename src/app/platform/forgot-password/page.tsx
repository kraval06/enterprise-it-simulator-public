import { notFound } from "next/navigation";
import { springMode } from "@/lib/backend";
import PlatformShell from "@/components/platform/PlatformShell";
import { ForgotPasswordForm } from "@/components/platform/PlatformAccountForms";

export const metadata = { title: "Forgot password" };

export default function ForgotPasswordPage() {
  if (!springMode()) notFound();
  return (
    <PlatformShell>
      <ForgotPasswordForm />
    </PlatformShell>
  );
}
