/**
 * Simulates the network delay and occasional transient failure of a real directory
 * sync (Entra Connect) or device check-in (Intune) call — spec section 18 explicitly
 * asks for "synchronization delays, failures, manual sync". Deliberately applied only
 * at the user-facing API route for an explicit "Sync now" action, never inside the
 * underlying service function itself (`syncToEntra`, `syncDevice`) — those stay
 * instant and reliable because other code depends on them unconditionally succeeding
 * (e.g. `createEmployee`/`setAdEnabled` sync to Entra inside the same transaction as
 * the AD write, and the ticket generator's compliance-drift scenario calls
 * `syncDevice` to persist the fault it just applied). A flaky *manual* sync button is
 * realistic; a flaky *internal consistency mechanism* would just be a bug.
 */
export async function simulateSyncLatency(minMs = 500, maxMs = 1600): Promise<void> {
  const delay = minMs + Math.random() * (maxMs - minMs);
  await new Promise((resolve) => setTimeout(resolve, delay));
}

/** ~1 in 12 manual syncs reports a transient failure, same as a real flaky connector. */
export function simulatedSyncFailed(probability = 0.08): boolean {
  return Math.random() < probability;
}
