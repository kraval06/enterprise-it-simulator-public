import { notFound } from "next/navigation";
import { devMailHelp, springMode } from "@/lib/backend";
import PlatformShell from "@/components/platform/PlatformShell";

export const metadata = { title: "Development outbox" };

/**
 * Development only. The outbox holds one-time links, so it is never fetched or shown by this server (which LAN devices
 * can reach under `npm run dev`): this page only points to the backend's own outbox page, which serves the computer it
 * runs on and nobody else. 404 when the outbox is off (always in production).
 */
export default async function DevOutboxPage({ searchParams }: { searchParams: Promise<{ to?: string }> }) {
  if (!springMode()) notFound();
  const help = await devMailHelp();
  if (!help?.outboxUrl) notFound();
  const { to } = await searchParams;
  const href = `${help.outboxUrl}${to ? `?to=${encodeURIComponent(to)}` : ""}`;
  return (
    <PlatformShell>
      <h1 className="text-xl font-semibold">Development outbox</h1>
      <p className="mt-2 text-sm text-slate-600">
        Without an SMTP server, verification and password-reset mail stays in the outbox. It contains one-time links, so only
        the computer running the backend can read it.
      </p>
      <p className="mt-4 text-sm">
        <a className="text-[#1e3799] underline" href={href}>Open the outbox</a> (backend running on this computer).
      </p>
      <p className="mt-2 text-sm text-slate-600">
        Backend in Docker: run <code>npm run dev:outbox</code>{to ? <> <code>-- {to}</code></> : null} in a terminal.
      </p>
    </PlatformShell>
  );
}
