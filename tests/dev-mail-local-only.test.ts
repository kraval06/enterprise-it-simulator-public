/**
 * The development outbox and local mail links hold one-time sign-in links. The backend serves them only over a direct
 * loopback connection (LocalOnly.java), at paths outside /api. A frontend server that fetched or proxied them would
 * relay them to whoever loaded its page, LAN devices included (`npm run dev` listens on 0.0.0.0), so it must never.
 * Source checks only, no database.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? files(p) : /\.(ts|tsx|mjs|js)$/.test(name) ? [p] : [];
  });
}

test("[dev-mail] no frontend code fetches the outbox or the local mail links", () => {
  for (const f of files("src")) {
    const text = readFileSync(f, "utf8");
    assert.doesNotMatch(text, /dev\/outbox|local-mail-link/, `${f} must not reach the development outbox or local mail links`);
  }
});

test("[dev-mail] the frontend proxies only /api to the backend", () => {
  const config = readFileSync("next.config.ts", "utf8");
  const sources = [...config.matchAll(/source:\s*"([^"]+)"/g)].map((m) => m[1]);
  assert.ok(sources.length > 0);
  for (const s of sources) assert.match(s, /^\/api\//, `rewrite ${s} must stay under /api`);
});
