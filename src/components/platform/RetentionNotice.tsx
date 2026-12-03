import { RETENTION_NOTICE } from "@/lib/accountPolicy";

/** The data-retention notice for registered accounts (registration and sign-in pages). */
export default function RetentionNotice() {
  return (
    <p className="rounded border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900" aria-label="Data retention notice">
      <strong>Data retention:</strong> {RETENTION_NOTICE}
    </p>
  );
}
