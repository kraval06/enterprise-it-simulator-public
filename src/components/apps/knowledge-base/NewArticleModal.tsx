"use client";

import { useState } from "react";
import { X, Loader2 } from "lucide-react";
import { useToastStore } from "@/store/toastStore";

export default function NewArticleModal({ onClose, onCreated }: { onClose: () => void; onCreated: () => void }) {
  const [title, setTitle] = useState("");
  const [category, setCategory] = useState("");
  const [symptoms, setSymptoms] = useState("");
  const [procedure, setProcedure] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const push = useToastStore((s) => s.push);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!title || !category || !symptoms || !procedure) {
      setError("Title, category, symptoms, and procedure are all required.");
      return;
    }
    setSaving(true);
    const res = await fetch("/api/articles", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title, category, symptoms, procedure }),
    });
    const data = await res.json();
    setSaving(false);
    if (!res.ok) {
      setError(data.error ?? "Failed to create article");
      push("error", data.error ?? "Failed to create article");
      return;
    }
    push("success", `${data.article.articleId} created.`);
    onCreated();
  }

  return (
    <div className="absolute inset-0 z-50 flex items-center justify-center bg-black/30">
      <div className="w-[480px] rounded-lg bg-white p-5 shadow-2xl">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-slate-800">New Knowledge Base Article</h2>
          <button onClick={onClose} className="rounded p-1 hover:bg-slate-100">
            <X size={16} />
          </button>
        </div>
        <form onSubmit={handleSubmit} className="flex flex-col gap-3 text-xs">
          <div>
            <label className="mb-1 block font-medium text-slate-600">Title</label>
            <input value={title} onChange={(e) => setTitle(e.target.value)} className="w-full rounded border border-slate-300 px-2 py-1.5" />
          </div>
          <div>
            <label className="mb-1 block font-medium text-slate-600">Category</label>
            <input value={category} onChange={(e) => setCategory(e.target.value)} className="w-full rounded border border-slate-300 px-2 py-1.5" placeholder="e.g. Networking" />
          </div>
          <div>
            <label className="mb-1 block font-medium text-slate-600">Symptoms</label>
            <textarea value={symptoms} onChange={(e) => setSymptoms(e.target.value)} rows={2} className="w-full rounded border border-slate-300 px-2 py-1.5" />
          </div>
          <div>
            <label className="mb-1 block font-medium text-slate-600">Procedure</label>
            <textarea value={procedure} onChange={(e) => setProcedure(e.target.value)} rows={4} className="w-full rounded border border-slate-300 px-2 py-1.5" />
          </div>
          {error && <p className="rounded bg-red-50 px-2 py-1.5 text-red-700">{error}</p>}
          <div className="mt-2 flex justify-end gap-2">
            <button type="button" onClick={onClose} className="rounded px-3 py-1.5 text-slate-600 hover:bg-slate-100">
              Cancel
            </button>
            <button type="submit" disabled={saving} className="flex items-center gap-1.5 rounded bg-blue-700 px-3 py-1.5 font-medium text-white hover:bg-blue-800 disabled:opacity-60">
              {saving && <Loader2 size={12} className="animate-spin" />}
              Create
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
