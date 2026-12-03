/**
 * The interactive-transaction queue (src/lib/prisma.ts): a failure, a nested transaction or a
 * callback that never finishes must never block the transactions queued behind it.
 * Runs against the throwaway test database (npm test).
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { PrismaClient } from "@prisma/client";
import { queueInteractiveTransactions } from "../src/lib/prisma";

const db = queueInteractiveTransactions(new PrismaClient());
after(() => db.$disconnect());

const count = () => db.$transaction(async (tx) => tx.operator.count());

test("[tx-queue] callers get Prisma's result or error, and every failure releases the queue", async () => {
  const results = await Promise.allSettled([
    db.$transaction((() => {
      throw new Error("sync failure");
    }) as never),
    db.$transaction(async () => {
      throw new Error("async failure");
    }),
    db.$transaction(async (tx) => tx.$queryRawUnsafe("SELECT * FROM no_such_table")),
    db.$transaction(async (tx) => {
      await new Promise((r) => setTimeout(r, 200));
      return tx.operator.count();
    }, { timeout: 50 }),
    count(),
  ]);
  assert.deepEqual(results.map((r) => r.status), ["rejected", "rejected", "rejected", "rejected", "fulfilled"]);
  assert.match(String((results[0] as PromiseRejectedResult).reason), /sync failure/);
  assert.match(String((results[1] as PromiseRejectedResult).reason), /async failure/);
  assert.equal((results[2] as PromiseRejectedResult).reason.code, "P2010");
  assert.equal((results[3] as PromiseRejectedResult).reason.code, "P2028");
  assert.ok((results[4] as PromiseFulfilledResult<number>).value > 0);
});

test("[tx-queue] interactive transactions run one at a time, in order", async () => {
  const events: string[] = [];
  const step = (name: string) => db.$transaction(async (tx) => {
    events.push(`${name} start`);
    await tx.operator.count();
    await new Promise((r) => setTimeout(r, 20));
    events.push(`${name} end`);
  });
  await Promise.all([step("a"), step("b"), step("c")]);
  assert.deepEqual(events, ["a start", "a end", "b start", "b end", "c start", "c end"]);
});

test("[tx-queue] a callback that never finishes holds the queue only until its maxWait + timeout", async () => {
  let hungSettled = false;
  const started = Date.now();
  void db.$transaction(async (tx) => {
    await tx.operator.count();
    await new Promise(() => {}); // never settles, and Prisma never rejects it either
  }, { maxWait: 200, timeout: 300 }).finally(() => (hungSettled = true));
  let limit: NodeJS.Timeout | undefined;
  const blocked = new Promise<never>((_, reject) => (limit = setTimeout(() => reject(new Error("the queue is still blocked by the hung transaction")), 3_000)));
  try {
    assert.ok((await Promise.race([count(), blocked])) > 0, "the next transaction runs");
  } finally {
    clearTimeout(limit);
  }
  const waited = Date.now() - started;
  assert.ok(waited >= 450, `it waited for the hung transaction's deadline (${waited} ms)`);
  assert.equal(hungSettled, false, "the hung callback is still pending");
});

test("[tx-queue] a transaction started inside another one is not queued behind it", async () => {
  const inner = await db.$transaction(async (tx) => {
    await tx.operator.count();
    // As without the queue: SQLite's lock is held by the outer transaction, so the inner one fails
    // after the busy timeout instead of waiting for its own outer transaction forever.
    return db.$transaction(async (t2) => t2.operator.count()).then(() => "ran", (e: { code?: string }) => e.code);
  }, { timeout: 15_000 });
  assert.equal(inner, "P1008");
  assert.ok((await count()) > 0, "the queue is free afterwards");
});
