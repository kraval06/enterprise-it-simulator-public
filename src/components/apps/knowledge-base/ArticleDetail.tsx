"use client";

import { useEffect, useState } from "react";
import { ArrowLeft, Bookmark, Loader2, Pencil, Trash2, Save, X } from "lucide-react";
import type { ArticleDetail as ArticleDetailType } from "./types";
import { useToastStore } from "@/store/toastStore";
import { useOperator } from "@/components/desktop/OperatorContext";

export default function ArticleDetail({ articleId, onBack, onChanged }: { articleId: string; onBack: () => void; onChanged: () => void }) {
  const [article, setArticle] = useState<ArticleDetailType | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<Partial<ArticleDetailType>>({});
  const [busy, setBusy] = useState(false);
  const push = useToastStore((s) => s.push);
  const operator = useOperator();

  async function load() {
    const res = await fetch(`/api/articles/${articleId}`);
    const data = await res.json();
    if (res.ok) setArticle(data.article);
  }

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional fetch on mount
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [articleId]);

  async function toggleBookmark() {
    const res = await fetch(`/api/articles/${articleId}/bookmark`, { method: "POST" });
    if (res.ok) {
      await load();
      onChanged();
    }
  }

  function startEdit() {
    if (!article) return;
    setDraft({ ...article });
    setEditing(true);
  }

  async function saveEdit() {
    setBusy(true);
    const res = await fetch(`/api/articles/${articleId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(draft),
    });
    const data = await res.json();
    setBusy(false);
    if (!res.ok) {
      push("error", data.error ?? "Failed to save");
      return;
    }
    push("success", "Article saved.");
    setEditing(false);
    await load();
    onChanged();
  }

  async function remove() {
    if (!confirm("Delete this knowledge base article? This cannot be undone.")) return;
    const res = await fetch(`/api/articles/${articleId}`, { method: "DELETE" });
    if (res.ok) {
      push("success", "Article deleted.");
      onChanged();
      onBack();
    }
  }

  if (!article) {
    return (
      <div className="flex h-full items-center justify-center text-slate-400">
        <Loader2 className="animate-spin" size={20} />
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-3 border-b border-slate-200 bg-slate-50 px-4 py-2.5">
        <button onClick={onBack} aria-label="Back to articles" title="Back to articles" className="rounded p-1 hover:bg-slate-200">
          <ArrowLeft size={16} />
        </button>
        <div>
          <p className="text-sm font-semibold text-slate-800">
            {article.articleId}: {article.title}
          </p>
          <p className="text-[11px] text-slate-500">
            {article.category} · Last updated {new Date(article.lastUpdated).toLocaleDateString()} {article.isDraft && "· DRAFT"}
          </p>
        </div>
        <div className="ml-auto flex gap-1.5">
          <button onClick={toggleBookmark} className="flex items-center gap-1 rounded px-2 py-1.5 text-xs hover:bg-slate-200">
            <Bookmark size={13} className={article.isBookmarked ? "fill-amber-500 text-amber-500" : "text-slate-500"} />
          </button>
          {operator.role === "ADMIN" && !editing && (
            <>
              <button onClick={startEdit} className="flex items-center gap-1 rounded bg-slate-700 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-slate-800">
                <Pencil size={11} /> Edit
              </button>
              <button onClick={remove} className="flex items-center gap-1 rounded bg-red-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-red-700">
                <Trash2 size={11} /> Delete
              </button>
            </>
          )}
          {editing && (
            <>
              <button onClick={saveEdit} disabled={busy} className="flex items-center gap-1 rounded bg-blue-700 px-2.5 py-1.5 text-xs font-medium text-white disabled:opacity-60">
                {busy ? <Loader2 size={11} className="animate-spin" /> : <Save size={11} />} Save
              </button>
              <button onClick={() => setEditing(false)} className="flex items-center gap-1 rounded px-2.5 py-1.5 text-xs text-slate-600 hover:bg-slate-200">
                <X size={11} /> Cancel
              </button>
            </>
          )}
        </div>
      </div>

      <div className="mrta-scroll flex-1 overflow-auto p-4 text-sm">
        {editing ? (
          <div className="flex flex-col gap-3 text-xs">
            <EditField label="Title" value={draft.title} onChange={(v) => setDraft((d) => ({ ...d, title: v }))} />
            <EditField label="Category" value={draft.category} onChange={(v) => setDraft((d) => ({ ...d, category: v }))} />
            <EditField label="Symptoms" value={draft.symptoms} onChange={(v) => setDraft((d) => ({ ...d, symptoms: v }))} multiline />
            <EditField label="Procedure" value={draft.procedure} onChange={(v) => setDraft((d) => ({ ...d, procedure: v }))} multiline rows={6} />
            <EditField label="Commands" value={draft.commands ?? ""} onChange={(v) => setDraft((d) => ({ ...d, commands: v }))} multiline />
            <EditField label="Expected Results" value={draft.expectedResults ?? ""} onChange={(v) => setDraft((d) => ({ ...d, expectedResults: v }))} multiline />
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={draft.isDraft ?? false} onChange={(e) => setDraft((d) => ({ ...d, isDraft: e.target.checked }))} />
              Mark as draft
            </label>
          </div>
        ) : (
          <div className="space-y-4">
            <Section label="Symptoms" value={article.symptoms} />
            {article.prerequisites && <Section label="Prerequisites" value={article.prerequisites} />}
            <Section label="Procedure" value={article.procedure} pre />
            {article.commands && <Section label="Commands" value={article.commands} pre mono />}
            {article.expectedResults && <Section label="Expected Results" value={article.expectedResults} />}
            {article.alternatives && <Section label="Troubleshooting Alternatives" value={article.alternatives} />}
            {article.escalationCriteria && <Section label="Escalation Criteria" value={article.escalationCriteria} />}
            {article.ticketLinks.length > 0 && (
              <div>
                <p className="mb-1 text-xs font-medium text-slate-500">Linked tickets</p>
                {article.ticketLinks.map((l) => (
                  <p key={l.ticket.id} className="text-xs text-slate-600">
                    <span className="font-mono">{l.ticket.number}</span> — {l.ticket.shortDescription} ({l.ticket.status})
                  </p>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function Section({ label, value, pre, mono }: { label: string; value: string; pre?: boolean; mono?: boolean }) {
  return (
    <div>
      <p className="mb-1 text-xs font-medium text-slate-500">{label}</p>
      {pre ? (
        <pre className={`whitespace-pre-wrap rounded border border-slate-100 bg-slate-50 p-3 text-xs text-slate-700 ${mono ? "font-mono" : "font-sans leading-relaxed"}`}>{value}</pre>
      ) : (
        <p className="whitespace-pre-line text-sm text-slate-700">{value}</p>
      )}
    </div>
  );
}

function EditField({
  label,
  value,
  onChange,
  multiline,
  rows = 3,
}: {
  label: string;
  value?: string;
  onChange: (v: string) => void;
  multiline?: boolean;
  rows?: number;
}) {
  return (
    <div>
      <label className="mb-1 block font-medium text-slate-600">{label}</label>
      {multiline ? (
        <textarea value={value ?? ""} onChange={(e) => onChange(e.target.value)} rows={rows} className="w-full rounded border border-slate-300 p-2" />
      ) : (
        <input value={value ?? ""} onChange={(e) => onChange(e.target.value)} className="w-full rounded border border-slate-300 p-2" />
      )}
    </div>
  );
}
