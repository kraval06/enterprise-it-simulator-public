#!/usr/bin/env node
/**
 * Which legacy API routes (src/app/api/**\/route.ts, by exported HTTP method) have no Spring equivalent yet.
 * Spring side: @RequestMapping("/api/v1/environments/{environmentId}...") + @Get/Post/Put/Patch/DeleteMapping in
 * backend/src/main/java. Paths compare with every {param} / [param] reduced to "*". Prints the missing ones; exit 1 if any.
 * Usage: node scripts/migration/route-coverage.mjs [--all]
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const walk = (d, f, out = []) => {
  for (const n of readdirSync(d)) {
    const p = join(d, n);
    if (statSync(p).isDirectory()) walk(p, f, out);
    else if (f(p)) out.push(p);
  }
  return out;
};
const norm = (p) => p.replace(/\{[^}]+\}|\[[^\]]+\]/g, "*").replace(/\/+$/, "") || "/";

// Legacy
const legacy = [];
for (const f of walk(join(root, "src/app/api"), (p) => /route\.tsx?$/.test(p))) {
  const path = "/" + relative(join(root, "src/app/api"), dirname(f)).split("\\\\").join("/");
  const src = readFileSync(f, "utf8");
  for (const m of src.matchAll(/export\s+(?:async\s+)?(?:function|const)\s+(GET|POST|PUT|PATCH|DELETE)\b/g)) legacy.push({ method: m[1], path: norm(path), file: relative(root, f) });
}

// Spring
const spring = new Set();
const PREFIX = "/api/v1/environments/{environmentId}";
for (const f of walk(join(root, "backend/src/main/java"), (p) => p.endsWith(".java"))) {
  const src = readFileSync(f, "utf8");
  if (!/@RestController/.test(src)) continue;
  const base = /@RequestMapping\(\s*(?:value\s*=\s*|path\s*=\s*)?"([^"]*)"/.exec(src.slice(0, src.indexOf("class ")))?.[1] ?? "";
  for (const m of src.matchAll(/@(?:[\w.]+\.)?(Get|Post|Put|Patch|Delete|Request)Mapping(?:\(([^)]*)\))?/g)) {
    if (m.index < src.indexOf("class ")) continue;
    const args = m[2] ?? "";
    const paths = [...args.matchAll(/"([^"]*)"/g)].map((x) => x[1]).filter((x) => x.startsWith("/") || x === "");
    const methods = m[1] === "Request" ? [...args.matchAll(/RequestMethod\.(\w+)/g)].map((x) => x[1]) : [m[1].toUpperCase()];
    for (const p of paths.length ? paths : [""]) {
      const full = base + p;
      if (!full.startsWith(PREFIX)) continue;
      for (const meth of methods) spring.add(`${meth} ${norm(full.slice(PREFIX.length) || "/")}`);
    }
  }
}

const all = process.argv.includes("--all");
let missing = 0;
for (const r of legacy.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method))) {
  const ok = spring.has(`${r.method} ${r.path}`);
  if (!ok) missing++;
  if (!ok || all) console.log(`${ok ? "✓" : "✗"} ${r.method.padEnd(6)} /api${r.path}  (${r.file})`);
}
console.log(`\n${legacy.length - missing}/${legacy.length} legacy routes have a Spring equivalent; ${missing} missing.`);
process.exitCode = missing ? 1 : 0;
