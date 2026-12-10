/**
 * Prisma Client must be generated (node_modules/.prisma/client, from prisma/schema.prisma) before anything imports
 * @prisma/client. `npm install` only tries: @prisma/client's postinstall first writes a placeholder that throws
 * "@prisma/client did not initialize yet", then runs `prisma generate`, and ignores it if that fails (seen on Windows,
 * where it runs alongside @prisma/engines' own install script). So the tools that need the client (the baseline build,
 * npm test) make sure of it themselves, the same way on every OS.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { nodeCli } from "./node-cli.mjs";

/** Text of the placeholder @prisma/client's postinstall leaves until a client is generated. */
export const PLACEHOLDER_MARKER = "did not initialize yet";

const read = (file) => readFileSync(file, "utf8").replace(/\r\n/g, "\n");

/** `{ ready: true }`, or `{ ready: false, reason }`: missing, only the placeholder, or generated from another schema. */
export function prismaClientState(root) {
  const dir = join(root, "node_modules", ".prisma", "client");
  for (const entry of ["default.js", "index.js"]) {
    const file = join(dir, entry);
    if (!existsSync(file)) return { ready: false, reason: "Prisma Client hasn't been generated (node_modules/.prisma/client is missing)" };
    if (read(file).includes(PLACEHOLDER_MARKER)) return { ready: false, reason: "Prisma Client hasn't been generated (npm install left only its placeholder)" };
  }
  const generated = join(dir, "schema.prisma");
  if (!existsSync(generated) || read(generated) !== read(join(root, "prisma", "schema.prisma"))) {
    return { ready: false, reason: "Prisma Client is out of date (prisma/schema.prisma changed since it was generated)" };
  }
  return { ready: true };
}

const defaultRun = (command, args, options) => spawnSync(command, args, options);

/**
 * Generate Prisma Client unless it's already current (a current client is left alone: regenerating it while a dev
 * server has the query engine loaded fails on Windows). Throws with the reason when it can't be made ready.
 * Returns whether it generated.
 */
export function ensurePrismaClient(root, { env = process.env, run = defaultRun, log = (m) => console.log(m) } = {}) {
  const before = prismaClientState(root);
  if (before.ready) return false;
  log(`▸ ${before.reason}: running prisma generate…`);
  const cmd = nodeCli("prisma", ["generate", "--schema", join(root, "prisma", "schema.prisma")], { root });
  const r = run(cmd.command, cmd.args, { cwd: root, env, stdio: "inherit" });
  if (r.error || r.status !== 0) {
    throw new Error(
      `prisma generate failed (${r.error ? r.error.message : `exit ${r.status ?? "killed"}`}). ` +
        "If it mentions EPERM or a file in use on Windows, stop any running dev server or simulator, then try again.",
    );
  }
  const after = prismaClientState(root);
  if (!after.ready) throw new Error(`prisma generate finished, but ${after.reason}.`);
  return true;
}
