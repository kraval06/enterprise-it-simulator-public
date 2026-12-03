"use client";

import { useEffect, useState } from "react";
import { Search, Bookmark, Plus } from "lucide-react";
import type { ArticleListItem } from "./types";
import ArticleDetail from "./ArticleDetail";
import NewArticleModal from "./NewArticleModal";
import { useOperator } from "@/components/desktop/OperatorContext";
import { useKbFocusStore } from "@/store/kbFocusStore";

export default function KnowledgeBaseApp() {
  const [articles, setArticles] = useState<ArticleListItem[]>([]);
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("");
  const [bookmarkedOnly, setBookmarkedOnly] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [showNew, setShowNew] = useState(false);
  const operator = useOperator();
  const focusedArticleId = useKbFocusStore((s) => s.articleId);
  const clearFocus = useKbFocusStore((s) => s.clear);

  // Another app (a ticket hint) asked to open a specific article.
  useEffect(() => {
    if (!focusedArticleId) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- consuming a one-shot cross-window request
    setSelectedId(focusedArticleId);
    clearFocus();
  }, [focusedArticleId, clearFocus]);

  async function load() {
    const params = new URLSearchParams();
    if (query) params.set("q", query);
    if (category) params.set("category", category);
    if (bookmarkedOnly) params.set("bookmarked", "true");
    const res = await fetch(`/api/articles?${params.toString()}`);
    const data = await res.json();
    if (res.ok) setArticles(data.articles);
  }

  useEffect(() => {
    const t = setTimeout(load, 250);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, category, bookmarkedOnly]);

  const categories = Array.from(new Set(articles.map((a) => a.category))).sort();

  if (selectedId) {
    return <ArticleDetail articleId={selectedId} onBack={() => setSelectedId(null)} onChanged={load} />;
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-2 border-b border-slate-200 bg-slate-50 px-4 py-2.5">
        <div className="flex h-8 flex-1 items-center gap-2 rounded border border-slate-300 bg-white px-2">
          <Search size={13} className="text-slate-400" />
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search the knowledge base" className="w-full text-xs outline-none" />
        </div>
        <select value={category} onChange={(e) => setCategory(e.target.value)} className="h-8 rounded border border-slate-300 px-2 text-xs">
          <option value="">All categories</option>
          {categories.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
        <button
          onClick={() => setBookmarkedOnly((b) => !b)}
          className={`flex h-8 items-center gap-1 rounded px-2 text-xs font-medium ${bookmarkedOnly ? "bg-amber-100 text-amber-700" : "bg-slate-100 text-slate-600"}`}
        >
          <Bookmark size={12} /> Bookmarked
        </button>
        {operator.role === "ADMIN" && (
          <button onClick={() => setShowNew(true)} className="flex h-8 items-center gap-1.5 rounded bg-blue-700 px-3 text-xs font-medium text-white hover:bg-blue-800">
            <Plus size={13} /> New Article
          </button>
        )}
      </div>

      <div className="mrta-scroll flex-1 overflow-auto">
        <table className="w-full border-collapse text-xs">
          <thead className="sticky top-0 bg-slate-100 text-left text-slate-600">
            <tr>
              <th className="px-3 py-2 font-medium">ID</th>
              <th className="px-3 py-2 font-medium">Title</th>
              <th className="px-3 py-2 font-medium">Category</th>
              <th className="px-3 py-2 font-medium">Last updated</th>
              <th className="px-3 py-2 font-medium"></th>
            </tr>
          </thead>
          <tbody>
            {articles.map((a) => (
              <tr key={a.id} onClick={() => setSelectedId(a.id)} className="cursor-pointer border-b border-slate-100 hover:bg-blue-50">
                <td className="px-3 py-1.5 font-mono text-slate-500">{a.articleId}</td>
                <td className="px-3 py-1.5 text-slate-800">
                  {a.title} {a.isDraft && <span className="ml-1 rounded bg-amber-100 px-1.5 py-0.5 text-[10px] text-amber-700">DRAFT</span>}
                </td>
                <td className="px-3 py-1.5 text-slate-500">{a.category}</td>
                <td className="px-3 py-1.5 text-slate-500">{new Date(a.lastUpdated).toLocaleDateString()}</td>
                <td className="px-3 py-1.5">{a.isBookmarked && <Bookmark size={12} className="fill-amber-500 text-amber-500" />}</td>
              </tr>
            ))}
            {articles.length === 0 && (
              <tr>
                <td colSpan={5} className="px-3 py-8 text-center text-slate-400">
                  No articles match this search.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {showNew && (
        <NewArticleModal
          onClose={() => setShowNew(false)}
          onCreated={() => {
            setShowNew(false);
            load();
          }}
        />
      )}
    </div>
  );
}
