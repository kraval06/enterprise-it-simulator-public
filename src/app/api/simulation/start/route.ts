import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { startSession } from "@/server/services/simulationService";
import { DIFFICULTIES, type Difficulty } from "@/lib/workload";

/** Starts a help desk simulation at the chosen workload difficulty (the sign-in
 * workload picker). Any running session is ended first, with its results kept. */
export const POST = withApiErrors(async (req: NextRequest) => {
  const actor = await requireOperator();
  const body = await req.json().catch(() => ({}));
  if (!DIFFICULTIES.includes(body.difficulty)) {
    return NextResponse.json({ error: "difficulty must be EASY, MEDIUM, or HARD" }, { status: 400 });
  }
  try {
    const summary = await startSession(actor, { difficulty: body.difficulty as Difficulty });
    return NextResponse.json({ summary }, { status: 201 });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Could not start the session" }, { status: 409 });
  }
});
