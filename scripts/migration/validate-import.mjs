#!/usr/bin/env node
/**
 * Value-level check of an imported environment against the SQLite database it was imported from.
 *
 *   node scripts/migration/validate-import.mjs <copy-of-dev.db> <environment-id>
 *
 * For each of the 78 legacy tables (backend/src/main/resources/legacy/model-map.json): the same ids, and for every row
 * every column equal after normalizing storage formats only (SQLite epoch-ms integers vs timestamptz, 0/1 vs
 * boolean, text vs jsonb, blobs as hex). Reads the SQLite file read-only and Postgres as the owner role (docker compose).
 * Exit code 1 on any difference. Prints counts only, never row contents beyond the first few differing ids/columns.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const [sqlitePath, env] = process.argv.slice(2);
if (!sqlitePath || !/^[0-9a-f-]{36}$/.test(env ?? "")) throw new Error("usage: validate-import.mjs <sqlite copy> <environment-id>");
const { models } = JSON.parse(readFileSync(resolve(root, "backend/src/main/resources/legacy/model-map.json"), "utf8"));

const sh = (cmd, args) => {
  const r = spawnSync(cmd, args, { cwd: root, encoding: "utf8", maxBuffer: 1 << 30 });
  if (r.status !== 0) throw new Error(`${cmd}: ${r.stderr}`);
  return r.stdout;
};
const sqlite = (sql) => JSON.parse(sh("sqlite3", ["-readonly", "-json", sqlitePath, sql]) || "[]");
const pg = (sql) => JSON.parse(sh("docker", ["compose", "exec", "-T", "postgres", "psql", "-U", "mrta_owner", "-d", "mrta", "-At", "-c", sql]) || "[]");

function norm(type, v, side) {
  if (v === null || v === undefined) return null;
  switch (type) {
    case "DateTime":
      return side === "sqlite" ? (typeof v === "number" ? v : Date.parse(String(v).replace(" ", "T") + (/[zZ+]/.test(String(v)) ? "" : "Z"))) : Date.parse(v);
    case "Boolean":
      return v === true || v === 1 || v === "1" || v === "t";
    case "Int":
    case "Float":
      return Number(v);
    case "Bytes":
      return side === "sqlite" ? String(v).toLowerCase() : String(v).replace(/^\\x/, "").toLowerCase();
    default: {
      // Text; JSON columns are jsonb on the Postgres side: compare parsed when both parse.
      if (side === "pg" && typeof v === "object") return JSON.stringify(v);
      return String(v);
    }
  }
}
const canon = (s) => {
  try {
    return JSON.stringify(JSON.parse(s));
  } catch {
    return s;
  }
};

let tablesOk = 0;
let rowsChecked = 0;
const problems = [];
for (const m of models) {
  const cols = m.columns;
  const legacyName = m.model;
  const sel = cols.map((c) => (c.type === "Bytes" ? `hex("${c.field}") AS "${c.field}"` : `"${c.field}"`)).join(", ");
  const a = sqlite(`SELECT ${sel} FROM "${legacyName}"`);
  const pgSel = cols.map((c) => (c.type === "Bytes" ? `encode("${c.column}", 'hex') AS "${c.field}"` : `"${c.column}" AS "${c.field}"`)).join(", ");
  const b = pg(`SELECT coalesce(json_agg(t), '[]') FROM (SELECT ${pgSel} FROM "${m.table}" WHERE environment_id = '${env}') t`);
  const key = (r, side) => (cols.some((c) => c.field === "id") ? String(r.id) : JSON.stringify(cols.map((c) => norm(c.type, r[c.field], side))));
  const left = new Map(a.map((r) => [key(r, "sqlite"), r]));
  const right = new Map(b.map((r) => [key(r, "pg"), r]));
  const diffs = [];
  if (left.size !== a.length || right.size !== b.length) diffs.push(`duplicate keys (sqlite ${a.length}/${left.size}, pg ${b.length}/${right.size})`);
  for (const k of left.keys()) if (!right.has(k)) diffs.push(`missing ${k.slice(0, 40)}`);
  for (const k of right.keys()) if (!left.has(k)) diffs.push(`extra ${k.slice(0, 40)}`);
  for (const [k, l] of left) {
    const r = right.get(k);
    if (!r) continue;
    for (const c of cols) {
      let x = norm(c.type, l[c.field], "sqlite");
      let y = norm(c.type, r[c.field], "pg");
      if (typeof x === "string" && typeof y === "string" && x !== y) {
        x = canon(x);
        y = canon(y);
      }
      if (x !== y) diffs.push(`${k.slice(0, 30)}.${c.field}`);
    }
  }
  rowsChecked += a.length;
  if (diffs.length) problems.push(`${m.table} (${legacyName}): ${diffs.length} difference(s): ${diffs.slice(0, 5).join(", ")}`);
  else tablesOk++;
}
console.log(`tables identical: ${tablesOk}/${models.length}; rows checked: ${rowsChecked}`);
for (const p of problems) console.log(`  DIFF ${p}`);
process.exitCode = problems.length ? 1 : 0;
