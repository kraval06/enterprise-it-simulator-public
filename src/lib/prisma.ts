import { AsyncLocalStorage } from "node:async_hooks";
import { PrismaClient } from "@prisma/client";

// Standard Next.js dev-mode singleton to avoid exhausting SQLite connections
// across hot reloads.
const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

export const prisma = globalForPrisma.prisma ?? queueInteractiveTransactions(
  new PrismaClient({
    log: process.env.NODE_ENV === "development" ? ["error", "warn"] : ["error"],
  })
);

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.prisma = prisma;
}

/**
 * Runs this client's interactive transactions (`$transaction(async (tx) => …)`) one at a time,
 * queued in Node. Batch transactions (`$transaction([…])`) and single queries are unchanged.
 *
 * Why: on SQLite Prisma starts every transaction with `BEGIN IMMEDIATE`, so only one can hold
 * the write lock and the others wait for it in SQLite's busy handler, which sleeps on one of the
 * query engine's worker threads (one per CPU). An interactive transaction needs a worker thread
 * for every query it sends. When as many transactions are waiting as there are threads, the one
 * holding the lock can't run its next query, nothing progresses until the waiters' 5-second busy
 * timeout, and they fail with P1008 "Socket timeout". Five onboarding wizards reserving at once
 * did this on a 4-CPU CI runner. SQLite allows one writer at a time anyway, so waiting here, off
 * the engine's threads, costs no parallelism and lets every transaction run in turn.
 *
 * Guarantees:
 * - Each caller gets exactly what Prisma returns or throws; a failure never blocks the queue.
 * - The next transaction starts when this one settles, or at the latest after its `maxWait +
 *   timeout` (Prisma's defaults: 2 s + 5 s). By then Prisma has given up starting it or has rolled
 *   it back and released the lock, but a callback stuck on something other than the database
 *   never settles its promise (Prisma doesn't reject it), and must not hold up everyone else.
 * - A transaction started inside another one's callback (which would wait for its own outer
 *   transaction forever) is not queued: it behaves exactly as without the queue. So does anything
 *   the callback starts and leaves running after it returns (it inherits the same async context).
 */
export function queueInteractiveTransactions(client: PrismaClient): PrismaClient {
  const inTransaction = new AsyncLocalStorage<true>();
  const run = client.$transaction.bind(client) as (arg: unknown, options?: unknown) => Promise<unknown>;
  let tail: Promise<void> = Promise.resolve();
  client.$transaction = ((arg: unknown, options?: { maxWait?: number; timeout?: number }) => {
    if (typeof arg !== "function" || inTransaction.getStore()) return run(arg, options);
    const previous = tail;
    let release!: () => void;
    tail = new Promise<void>((resolve) => (release = resolve));
    return previous.then(async () => {
      // Not unref'd: while this is pending it is what wakes the queue, so a short-lived script must not exit before it.
      const deadline = setTimeout(release, (options?.maxWait ?? PRISMA_DEFAULT_MAX_WAIT_MS) + (options?.timeout ?? PRISMA_DEFAULT_TIMEOUT_MS));
      try {
        return await inTransaction.run(true, () => run(arg, options));
      } finally {
        clearTimeout(deadline);
        release();
      }
    });
  }) as PrismaClient["$transaction"];
  return client;
}

/** Prisma's interactive-transaction defaults (no `transactionOptions` are set on the client above). */
const PRISMA_DEFAULT_MAX_WAIT_MS = 2_000;
const PRISMA_DEFAULT_TIMEOUT_MS = 5_000;
