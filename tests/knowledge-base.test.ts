/**
 * The maintained Knowledge Base: an article for every ticket scenario, every article a
 * hint links to exists, the sync is idempotent and never overwrites an article someone
 * edited. Runs against the throwaway test database (npm test), never prisma/dev.db.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PrismaClient, type Operator } from "@prisma/client";
import { SCENARIOS } from "../src/server/scenarios/definitions";
import { articleTitleForScenario, maintainedArticles, handwrittenArticles } from "../src/server/knowledge/kbCatalog";
import { ensureKnowledgeBase } from "../src/server/services/knowledgeSyncService";
import { updateArticle } from "../src/server/services/knowledgeService";
import { primaryAdmin } from "../src/server/services/administratorAccount";

const prisma = new PrismaClient();
let admin: Operator;

before(async () => {
  admin = await prisma.operator.findUniqueOrThrow({ where: { username: primaryAdmin().username } });
  await ensureKnowledgeBase();
});
after(() => prisma.$disconnect());

test("knowledge base: every ticket scenario links to an article that exists", async () => {
  const titles = new Set((await prisma.knowledgeArticle.findMany({ select: { title: true } })).map((a) => a.title));
  const missing = SCENARIOS.filter((s) => {
    const t = articleTitleForScenario(s.id);
    return !t || !titles.has(t);
  }).map((s) => s.id);
  assert.deepEqual(missing, [], "scenarios with no KB article");
});

test("knowledge base: every article a hint names exists (no broken links)", async () => {
  const titles = new Set((await prisma.knowledgeArticle.findMany({ select: { title: true } })).map((a) => a.title));
  const src = readFileSync(new URL("../src/server/services/ticketHintService.ts", import.meta.url), "utf8");
  const named = [...src.matchAll(/kbTitle:[^\n]*/g)]
    .flatMap((m) => [...m[0].matchAll(/"((?:[^"\\]|\\.)+)"/g)].map((x) => JSON.parse(`"${x[1]}"`) as string))
    .filter((t) => t.includes(" ")); // titles, not identifiers such as serviceName === "Spooler"
  assert.ok(named.length > 15, "found the hint KB titles");
  assert.deepEqual(named.filter((t) => !titles.has(t)), []);
  for (const a of maintainedArticles()) assert.ok(titles.has(a.title), `missing ${a.title}`);
});

test("knowledge base: maintained articles are complete, generic and match the current policy", () => {
  const all = maintainedArticles();
  assert.ok(all.length >= 100, `${all.length} maintained articles`);
  const titles = all.map((a) => a.title);
  assert.equal(new Set(titles).size, titles.length, "titles are unique");
  for (const a of all) {
    const text = [a.symptoms, a.procedure, a.commands, a.expectedResults, a.alternatives].join("\n");
    assert.ok(a.symptoms.trim() && a.procedure.trim(), `${a.title}: symptoms and procedure`);
    assert.doesNotMatch(text, /\{\w+\}|‹|undefined|\[object/, `${a.title}: unfilled placeholder`);
    assert.doesNotMatch(text, /\b1[0-9] characters\b/, `${a.title}: stale password length`);
  }
  const pw = handwrittenArticles().find((a) => a.title === "Password requirements for simulator accounts")!;
  assert.match(pw.procedure, /at least 8 characters/);
});

test("knowledge base: sync is idempotent and keeps KB numbers", async () => {
  const kb1 = await prisma.knowledgeArticle.findUniqueOrThrow({ where: { articleId: "KB0001" } });
  const again = await ensureKnowledgeBase();
  assert.deepEqual([again.created, again.updated], [[], []]);
  assert.equal((await prisma.knowledgeArticle.findUniqueOrThrow({ where: { articleId: "KB0001" } })).title, kb1.title);
});

test("knowledge base: a stale article is refreshed, but a hand-edited one is never overwritten", async () => {
  const stale = await prisma.knowledgeArticle.findFirstOrThrow({ where: { title: "Troubleshooting Windows Update error 0x80070422" } });
  await prisma.knowledgeArticle.update({ where: { id: stale.id }, data: { procedure: "out of date" } });
  const refreshed = await ensureKnowledgeBase();
  assert.ok(refreshed.updated.includes(stale.articleId));
  assert.notEqual((await prisma.knowledgeArticle.findUniqueOrThrow({ where: { id: stale.id } })).procedure, "out of date");

  const mine = await prisma.knowledgeArticle.findFirstOrThrow({ where: { title: "Device Manager problem codes and what fixes each" } });
  await updateArticle(mine.id, { procedure: "Our team's own procedure." }, admin);
  const kept = await ensureKnowledgeBase();
  assert.ok(kept.keptEdited.includes(mine.articleId));
  assert.equal((await prisma.knowledgeArticle.findUniqueOrThrow({ where: { id: mine.id } })).procedure, "Our team's own procedure.");
});
