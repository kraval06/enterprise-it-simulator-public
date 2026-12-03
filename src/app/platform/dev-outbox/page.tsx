import { notFound } from "next/navigation";
import { backendGet, springMode } from "@/lib/backend";
import PlatformShell from "@/components/platform/PlatformShell";

export const metadata = { title: "Development outbox" };

interface Message {
  id: string;
  to: string;
  subject: string;
  body: string | null;
  status: string;
  createdAt: string;
}

/** Development only (the backend answers 404 unless MRTA_DEV_OUTBOX is on): mail the platform would have sent. */
export default async function DevOutboxPage() {
  if (!springMode()) notFound();
  const r = await backendGet<Message[]>("/api/v1/dev/outbox");
  if (!r.body) notFound();
  return (
    <PlatformShell wide>
      <h1 className="text-xl font-semibold">Development outbox</h1>
      <p className="mb-4 text-sm text-slate-500">
        Mail the platform queued (newest first). Without an SMTP server it stays here; this page exists only in development.
      </p>
      {r.body.length === 0 && <p className="text-sm">No mail yet.</p>}
      <ul className="space-y-3">
        {r.body.map((m) => (
          <li key={m.id} className="rounded border border-slate-200 p-3 text-sm" data-outbox-to={m.to}>
            <div className="flex flex-wrap justify-between gap-2 text-xs text-slate-500">
              <span>To {m.to}</span>
              <span>{new Date(m.createdAt).toLocaleString()} · {m.status}</span>
            </div>
            <div className="font-medium">{m.subject}</div>
            <pre className="mt-2 whitespace-pre-wrap break-all font-sans text-xs">{m.body ?? "(sent; body removed)"}</pre>
          </li>
        ))}
      </ul>
    </PlatformShell>
  );
}
