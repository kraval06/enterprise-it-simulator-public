import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { readKey, setRegistryValue, deleteRegistryValue } from "@/server/services/registryService";

const fail = (err: unknown) => NextResponse.json({ error: err instanceof Error ? err.message : "Registry operation failed" }, { status: 400 });

export const GET = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  await requireOperator();
  const { id } = await params;
  try {
    return NextResponse.json(await readKey(id, req.nextUrl.searchParams.get("path") ?? "HKLM"));
  } catch (err) {
    return fail(err);
  }
});

/** { path, name, type, data } — create or modify a value. */
export const PUT = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator();
  const { id } = await params;
  const b = await req.json().catch(() => ({}));
  if (typeof b.path !== "string" || typeof b.name !== "string" || typeof b.type !== "string" || typeof b.data !== "string") return NextResponse.json({ error: "path, name, type and data are required" }, { status: 400 });
  try {
    return NextResponse.json(await setRegistryValue(id, b.path, b.name, b.type, b.data, actor));
  } catch (err) {
    return fail(err);
  }
});

/** { path, name } */
export const DELETE = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator();
  const { id } = await params;
  const b = await req.json().catch(() => ({}));
  if (typeof b.path !== "string" || typeof b.name !== "string") return NextResponse.json({ error: "path and name are required" }, { status: 400 });
  try {
    return NextResponse.json(await deleteRegistryValue(id, b.path, b.name, actor));
  } catch (err) {
    return fail(err);
  }
});
