"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Paperclip, Download, X, Loader2 } from "lucide-react";
import { useToastStore } from "@/store/toastStore";

interface Attachment {
  id: string;
  fileName: string;
  contentType: string;
  sizeBytes: number;
  uploadedBy: string;
  createdAt: string;
}

/** Ticket attachments: upload (2 MB, images/PDF/text/Office/ZIP), download, remove. */
export default function TicketAttachments({ ticketId, onChanged }: { ticketId: string; onChanged: () => void }) {
  const push = useToastStore((s) => s.push);
  const [items, setItems] = useState<Attachment[]>([]);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const load = useCallback(async () => {
    const res = await fetch(`/api/tickets/${ticketId}/attachments`);
    if (res.ok) setItems((await res.json()).attachments);
  }, [ticketId]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load on mount
    load();
  }, [load]);

  async function upload(files: FileList | null) {
    if (!files?.length) return;
    setBusy(true);
    for (const file of Array.from(files)) {
      const body = new FormData();
      body.append("file", file);
      const res = await fetch(`/api/tickets/${ticketId}/attachments`, { method: "POST", body });
      const data = await res.json();
      push(res.ok ? "success" : "error", res.ok ? `Attached ${data.attachment.fileName}.` : data.error);
    }
    setBusy(false);
    if (input.current) input.current.value = "";
    await load();
    onChanged();
  }

  async function remove(a: Attachment) {
    const res = await fetch(`/api/tickets/${ticketId}/attachments/${a.id}`, { method: "DELETE" });
    push(res.ok ? "success" : "error", res.ok ? `Removed ${a.fileName}.` : "Couldn't remove the attachment.");
    await load();
    onChanged();
  }

  return (
    <div className="mb-4" data-testid="ticket-attachments">
      <div className="mb-2 flex items-center justify-between">
        <p className="text-xs font-medium text-slate-500">Attachments</p>
        <label className="flex cursor-pointer items-center gap-1 rounded px-2 py-1 text-[11px] text-blue-700 hover:bg-blue-50">
          {busy ? <Loader2 size={11} className="animate-spin" /> : <Paperclip size={11} />} Attach file
          <input ref={input} type="file" multiple className="hidden" onChange={(e) => upload(e.target.files)} disabled={busy} aria-label="Attach file" />
        </label>
      </div>
      {items.length === 0 ? (
        <p className="text-[11px] text-slate-400">No attachments. Up to 2 MB each: images, PDF, text/log/CSV, Office documents or ZIP.</p>
      ) : (
        <ul className="space-y-1">
          {items.map((a) => (
            <li key={a.id} className="flex items-center gap-2 rounded border border-slate-100 px-2 py-1 text-xs" data-attachment={a.fileName}>
              <Paperclip size={11} className="text-slate-400" />
              <a href={`/api/tickets/${ticketId}/attachments/${a.id}`} download={a.fileName} className="min-w-0 truncate text-blue-700 hover:underline">
                {a.fileName}
              </a>
              <span className="shrink-0 text-[10px] text-slate-400">
                {Math.ceil(a.sizeBytes / 1024)} KB · {a.uploadedBy} · {new Date(a.createdAt).toLocaleString()}
              </span>
              <a href={`/api/tickets/${ticketId}/attachments/${a.id}`} download={a.fileName} aria-label={`Download ${a.fileName}`} className="ml-auto rounded p-0.5 text-slate-500 hover:bg-slate-100">
                <Download size={11} />
              </a>
              <button onClick={() => remove(a)} aria-label={`Remove ${a.fileName}`} className="rounded p-0.5 text-slate-400 hover:bg-red-50 hover:text-red-600">
                <X size={11} />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
