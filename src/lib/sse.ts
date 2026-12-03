/**
 * Server-Sent Events for ticket timelines. The database is the source of truth: each
 * connection polls the persisted TicketEvent rows (cheap, indexed by ticket + id) and
 * sends only rows newer than its cursor. Each event carries `id:`, so a reconnecting
 * EventSource sends Last-Event-ID and resumes without duplicates; a fresh page load gets
 * the full history first. Every open tab has its own cursor over the same rows, so tabs
 * stay in sync. `Cache-Control: no-transform` keeps compression from buffering the stream.
 */
export interface StreamPayload {
  events: { id: number }[];
  ticket: unknown;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function timelineStream(
  req: Request,
  load: (afterId: number) => Promise<StreamPayload | null>,
  opts: { intervalMs?: number; stillAllowed?: () => Promise<boolean> } = {}
) {
  const encoder = new TextEncoder();
  const url = new URL(req.url);
  let lastId = Number(req.headers.get("last-event-id") ?? url.searchParams.get("after") ?? 0) || 0;
  const interval = opts.intervalMs ?? 1000;
  let closed = false;

  const stream = new ReadableStream({
    async start(controller) {
      const send = (chunk: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          closed = true;
        }
      };
      const close = () => {
        if (closed) return;
        closed = true;
        try {
          controller.close();
        } catch {
          // already closed
        }
      };
      req.signal.addEventListener("abort", close);
      send("retry: 2000\n\n");
      let lastTicket = "";
      for (let tick = 0; !closed; tick++) {
        try {
          if (opts.stillAllowed && tick > 0 && tick % 15 === 0 && !(await opts.stillAllowed())) {
            send(`event: end\ndata: ${JSON.stringify({ reason: "Your session ended." })}\n\n`);
            close();
            break;
          }
          const data = await load(lastId);
          if (!data) {
            send(`event: end\ndata: ${JSON.stringify({ reason: "Ticket not found." })}\n\n`);
            close();
            break;
          }
          for (const e of [...data.events].sort((a, b) => a.id - b.id)) {
            send(`id: ${e.id}\nevent: activity\ndata: ${JSON.stringify(e)}\n\n`);
            lastId = Math.max(lastId, e.id);
          }
          const t = JSON.stringify(data.ticket);
          if (t !== lastTicket) {
            lastTicket = t;
            send(`event: ticket\ndata: ${t}\n\n`);
          }
          if (tick % 15 === 14) send(": keep-alive\n\n");
        } catch (err) {
          console.error("[sse] timeline poll failed:", err);
        }
        await sleep(interval);
      }
    },
    cancel() {
      closed = true;
    },
  });
  return new Response(stream, {
    headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" },
  });
}
