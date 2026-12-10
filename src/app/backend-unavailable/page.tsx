import Link from "next/link";
import { backendUrl } from "@/lib/backend";

export const metadata = { title: "Backend not reachable" };
export const dynamic = "force-dynamic";

/**
 * Shown instead of a crash when the frontend can't reach the Spring backend (src/lib/backend.ts). Must not call the
 * backend itself. The technical detail (the address it tried) is shown only in development.
 */
export default function BackendUnavailablePage() {
  const dev = process.env.NODE_ENV !== "production";
  return (
    <main className="mx-auto max-w-xl px-6 py-16 text-slate-800">
      <h1 className="text-xl font-semibold">The simulator&apos;s backend isn&apos;t responding</h1>
      <p className="mt-3 text-sm text-slate-600">
        It may still be starting (that takes up to a minute), or it isn&apos;t running.{" "}
        <Link className="text-[#1e3799] underline" href="/platform/login">Try again</Link>
      </p>
      <h2 className="mt-8 text-sm font-semibold">Running it on your own computer?</h2>
      <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-slate-600">
        <li><code>npm run setup</code> starts the complete application (database, backend and web app) in Docker.</li>
        <li>
          <code>npm run dev</code> is only the web app, for frontend work: it needs a backend that is already running
          (for example the one <code>npm run setup</code> started, with the setup&apos;s web app stopped or on another port).
        </li>
        <li><code>npm run status</code> shows what is running.</li>
      </ul>
      {dev && <p className="mt-6 text-xs text-slate-500">Tried: {backendUrl()} (MRTA_BACKEND_URL)</p>}
    </main>
  );
}
