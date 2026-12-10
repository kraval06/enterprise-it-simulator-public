/**
 * Prisma Client generation before the baseline build and npm test (scripts/lib/prisma-client.mjs). A clean `npm install`
 * can leave only @prisma/client's placeholder (it ignores a failed generate; seen on Windows CI), and the seed then died
 * with "@prisma/client did not initialize yet". Uses throwaway folders and the real placeholder Prisma ships; no
 * database. CI also runs the real thing: scripts/ci/installer-check.mjs --simulate-ungenerated-client.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PLACEHOLDER_MARKER, ensurePrismaClient, prismaClientState } from "../scripts/lib/prisma-client.mjs";

const REAL_PLACEHOLDER = join("node_modules", "@prisma", "client", "scripts", "default-index.js");
const SCHEMA = 'generator client {\n  provider = "prisma-client-js"\n}\n';

/** A fake project: prisma/schema.prisma, the prisma package's bin entry, and a client in the given state. */
function project(client: "missing" | "placeholder" | "generated" | "stale") {
  const root = mkdtempSync(join(tmpdir(), "prisma client "));
  mkdirSync(join(root, "prisma"));
  writeFileSync(join(root, "prisma", "schema.prisma"), SCHEMA);
  mkdirSync(join(root, "node_modules", "prisma", "build"), { recursive: true });
  writeFileSync(join(root, "node_modules", "prisma", "package.json"), JSON.stringify({ bin: { prisma: "build/index.js" } }));
  const dir = join(root, "node_modules", ".prisma", "client");
  if (client !== "missing") mkdirSync(dir, { recursive: true });
  if (client === "placeholder") for (const f of ["default.js", "index.js"]) copyFileSync(REAL_PLACEHOLDER, join(dir, f));
  if (client === "generated" || client === "stale") generate(root, client === "stale" ? SCHEMA + "// older\n" : SCHEMA);
  return root;
}
/** What `prisma generate` leaves: entry points and a copy of the schema it was generated from. */
function generate(root: string, schema = readFileSync(join(root, "prisma", "schema.prisma"), "utf8")) {
  const dir = join(root, "node_modules", ".prisma", "client");
  mkdirSync(dir, { recursive: true });
  for (const f of ["default.js", "index.js"]) writeFileSync(join(dir, f), "module.exports = { ...require('#main-entry-point') }\n");
  writeFileSync(join(dir, "schema.prisma"), schema);
}
const ok = { status: 0, error: undefined };

test("[prisma-client] Prisma's real placeholder is what's detected", () => {
  assert.match(readFileSync(REAL_PLACEHOLDER, "utf8"), new RegExp(PLACEHOLDER_MARKER), "Prisma changed its placeholder: update PLACEHOLDER_MARKER");
});

test("[prisma-client] a clean install's states: missing, placeholder, stale, current", () => {
  const cases = [
    ["missing", false, /node_modules\/\.prisma\/client is missing/],
    ["placeholder", false, /left only its placeholder/],
    ["stale", false, /out of date/],
    ["generated", true, null],
  ] as const;
  for (const [state, ready, reason] of cases) {
    const root = project(state);
    try {
      const s = prismaClientState(root);
      assert.equal(s.ready, ready, state);
      if (reason) assert.match(s.ready ? "" : s.reason, reason, state);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("[prisma-client] a schema checked out with CRLF (Windows) still counts as current", () => {
  const root = project("generated");
  try {
    writeFileSync(join(root, "prisma", "schema.prisma"), SCHEMA.replace(/\n/g, "\r\n"));
    assert.deepEqual(prismaClientState(root), { ready: true });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("[prisma-client] ensure: generates from the placeholder with node + prisma's entry point, then re-checks", () => {
  const root = project("placeholder");
  try {
    const calls: { command: string; args: string[]; cwd?: unknown }[] = [];
    const generated = ensurePrismaClient(root, {
      log: () => {},
      run: (command, args, options) => {
        calls.push({ command, args, cwd: options.cwd });
        generate(root);
        return ok;
      },
    });
    assert.equal(generated, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, process.execPath, "Node itself, never a .bin/.cmd shim");
    assert.deepEqual(calls[0].args, [join(root, "node_modules", "prisma", "build", "index.js"), "generate", "--schema", join(root, "prisma", "schema.prisma")]);
    assert.equal(calls[0].cwd, root);
    assert.deepEqual(prismaClientState(root), { ready: true });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("[prisma-client] ensure: a current client is left alone (no regeneration)", () => {
  const root = project("generated");
  try {
    assert.equal(ensurePrismaClient(root, { run: () => assert.fail("must not run prisma generate") }), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("[prisma-client] ensure: fails clearly when generate fails or leaves the placeholder", () => {
  for (const [name, run, message] of [
    ["exit 1", () => ({ status: 1, error: undefined }), /prisma generate failed \(exit 1\)[\s\S]*EPERM/],
    ["can't start", () => ({ status: null, error: new Error("spawn EACCES") }), /prisma generate failed \(spawn EACCES\)/],
    ["no effect", () => ok, /finished, but Prisma Client hasn't been generated/],
  ] as const) {
    const root = project("placeholder");
    try {
      assert.throws(() => ensurePrismaClient(root, { run, log: () => {} }), message, name);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("[prisma-client] the baseline build and npm test ensure the client before anything imports it", () => {
  for (const [file, first] of [
    ["scripts/migration/build-baseline.mjs", 'run("prisma", ["migrate", "deploy"])'],
    ["scripts/run-tests.mjs", 'run("prisma", ["migrate", "deploy"])'],
  ] as const) {
    const src = readFileSync(file, "utf8");
    const ensure = src.indexOf("ensurePrismaClient(root");
    assert.ok(ensure > 0, `${file} calls ensurePrismaClient`);
    assert.ok(ensure < src.indexOf(first) && ensure < src.indexOf("prisma/seed.ts"), `${file}: before migrating and seeding`);
  }
});
