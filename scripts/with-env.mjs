#!/usr/bin/env node
/**
 * Runs a command with extra environment variables, the same way on Windows, macOS and Linux (npm scripts run in cmd.exe
 * on Windows, where `KEY=value command` doesn't work):
 *
 *   node scripts/with-env.mjs MRTA_BACKEND=legacy next build
 *   node scripts/with-env.mjs SMOKE_BACKEND=legacy node scripts/browser-smoke.mjs
 *
 * `node` is this Node; any other command is a package in node_modules run through its JavaScript entry point (not the
 * node_modules/.bin shim, which is a .cmd file on Windows). Exits with the command's exit code.
 */
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Splits leading KEY=value pairs from the command. Exported for tests. */
export function parseArgs(argv) {
  const env = {};
  let i = 0;
  for (; i < argv.length; i++) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(argv[i]);
    if (!m) break;
    env[m[1]] = m[2];
  }
  if (i >= argv.length) throw new Error("usage: with-env.mjs KEY=value [KEY=value…] <command> [args…]");
  return { env, command: argv[i], args: argv.slice(i + 1) };
}

/** [executable, leading args] for a command: this Node, or a package's bin entry run with it. */
export function resolveCommand(command, root = ROOT) {
  if (command === "node") return [process.execPath, []];
  const require = createRequire(join(root, "package.json"));
  const manifestPath = require.resolve(`${command}/package.json`);
  const manifest = require(manifestPath);
  const entry = typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.[command];
  if (!entry) throw new Error(`${command} has no command-line entry point`);
  return [process.execPath, [join(dirname(manifestPath), entry)]];
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { env, command, args } = parseArgs(process.argv.slice(2));
    const [exe, lead] = resolveCommand(command);
    const child = spawn(exe, [...lead, ...args], { stdio: "inherit", env: { ...process.env, ...env } });
    for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => child.kill(sig));
    child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
