import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { prisma } from "@/lib/prisma";
import { replacePrinterSupply } from "@/server/services/hardwareService";
import { clearPrintQueue, restartPrintSpooler, setPrinterStatus, reinstallPrinterDriver } from "@/server/services/printerService";

const VALID_ACTIONS = ["clear-queue", "restart-spooler", "set-online", "set-offline", "reinstall-driver", "replace-toner", "replace-fuser"] as const;

export const POST = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator();
  const { id } = await params;
  const body = await req.json().catch(() => ({}));
  const action = body.action as (typeof VALID_ACTIONS)[number];

  if (!VALID_ACTIONS.includes(action)) {
    return NextResponse.json({ error: `action must be one of: ${VALID_ACTIONS.join(", ")}` }, { status: 400 });
  }

  if (action === "replace-toner" || action === "replace-fuser") {
    try {
      const { message } = await replacePrinterSupply(id, action === "replace-toner" ? "toner" : "fuser", actor);
      return NextResponse.json({ message, printer: await prisma.printer.findUniqueOrThrow({ where: { id } }) });
    } catch (err) {
      return NextResponse.json({ error: err instanceof Error ? err.message : "Couldn't replace it" }, { status: 400 });
    }
  }
  let printer;
  switch (action) {
    case "clear-queue":
      printer = await clearPrintQueue(id, actor);
      break;
    case "restart-spooler":
      printer = await restartPrintSpooler(id, actor);
      break;
    case "set-online":
      printer = await setPrinterStatus(id, "Online", actor);
      break;
    case "set-offline":
      printer = await setPrinterStatus(id, "Offline", actor);
      break;
    case "reinstall-driver":
      printer = await reinstallPrinterDriver(id, actor);
      break;
  }

  return NextResponse.json({ printer });
});
