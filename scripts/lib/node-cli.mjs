/**
 * Running a package's command-line tool (prisma, tsx…) the same way on Windows, macOS and Linux: its JavaScript entry
 * point (package.json "bin") with this Node, never node_modules/.bin/<name>. On Windows those shims are .cmd files,
 * which child_process can't start without a shell (and a shell would split paths with spaces); elsewhere they're
 * symlinks or sh scripts. Pure functions with injectable platform pieces, so both paths are tested on any OS.
 */
import { createRequire } from "node:module";
import path from "node:path";

export { sqliteFileUrl } from "./sqlite-url.mjs";

const require = createRequire(import.meta.url);

/** Absolute path of `pkg`'s command-line entry (the bin named after the package, or its only bin). */
export function packageCli(pkg, { root, platform = process.platform, readManifest = (file) => require(file), binName = pkg } = {}) {
  const p = platform === "win32" ? path.win32 : path.posix;
  const dir = p.join(root, "node_modules", pkg);
  const manifest = readManifest(p.join(dir, "package.json"));
  const entry = typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.[binName];
  if (!entry) throw new Error(`${pkg} has no "${binName}" command-line entry in its package.json`);
  return p.join(dir, entry);
}

/** `{ command, args }` to pass to spawn/spawnSync/execFile: Node itself, then the tool's entry point and its arguments. */
export function nodeCli(pkg, args = [], { execPath = process.execPath, ...options } = {}) {
  return { command: execPath, args: [packageCli(pkg, options), ...args] };
}
