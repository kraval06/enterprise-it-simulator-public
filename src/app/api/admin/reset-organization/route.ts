import { NextResponse } from "next/server";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { dirname } from "node:path";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";

const execFileAsync = promisify(execFile);

/**
 * "Reset the entire fictional organization" (spec section 16). Deliberately shells out
 * to the exact same, already-tested `prisma/seed.ts` rather than duplicating its logic
 * in a second code path — this guarantees the reset state is identical to a fresh
 * `npm run db:seed`. Because the seed script wipes the Operator/Session tables too,
 * this action logs out *everyone*, including the admin who triggered it — that's
 * correct simulator behavior (matches disclosing this clearly in the UI), not a bug.
 */
export const POST = withApiErrors(async () => {
  await requireOperator("ADMIN");

  // npx from the same Node installation that runs this server, wherever it is installed.
  const nodeBin = dirname(process.execPath);
  await execFileAsync("npx", ["tsx", "prisma/seed.ts"], {
    cwd: process.cwd(),
    env: { ...process.env, PATH: `${nodeBin}:${process.env.PATH ?? ""}` },
    timeout: 120_000,
  });

  return NextResponse.json({ ok: true, message: "Organization reset to factory defaults. You will need to sign in again." });
});
