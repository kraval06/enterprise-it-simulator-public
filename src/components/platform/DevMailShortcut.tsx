import type { DevMailHelp } from "@/lib/backend";

/**
 * Local development only (shown when the backend reports a development mail aid; never in production): continue with the
 * verification or reset link that was just queued, instead of waiting for mail that a laptop without SMTP never sends.
 * The local link is a plain navigation to the backend, which checks that the browser is on its own computer and then
 * redirects to the normal page with the normal one-time token.
 */
export default function DevMailShortcut({ help, email, kind }: { help: DevMailHelp | null; email: string; kind: "reset" | "verify" }) {
  if (!help || (!help.localLinkUrl && !help.outboxUrl)) return null;
  return (
    <div className="space-y-2 rounded border border-amber-300 bg-amber-50 p-3 text-sm" data-dev-mail-shortcut>
      <p className="font-semibold text-amber-900">Local development: no mail server</p>
      {help.localLinkUrl && (
        <form method="get" action={help.localLinkUrl}>
          <input type="hidden" name="to" value={email} />
          <input type="hidden" name="kind" value={kind} />
          <button className="rounded bg-amber-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-800">
            {kind === "reset" ? "Continue to choose a new password" : "Continue to confirm my address"}
          </button>
          <span className="mt-1 block text-xs text-amber-900">Works only in a browser on the computer running the backend.</span>
        </form>
      )}
      {help.outboxUrl && (
        <p className="text-xs text-amber-900">
          Or read the message in the{" "}
          <a className="underline" href={`${help.outboxUrl}?to=${encodeURIComponent(email)}`}>development outbox</a>{" "}
          (this computer only; with the backend in Docker, run <code>npm run dev:outbox</code>).
        </p>
      )}
    </div>
  );
}
